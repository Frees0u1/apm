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
import { ordinaryAnswer, screenshotAnswer } from "../supervisor-gates.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { actionFor, decide, normalize, unitsOf } from "../broker.mjs";
import { apmFlowCommand, prepare } from "../broker-classify.mjs";
import { matches } from "../rules.mjs";
import { normalizeDenialShape } from "../denial-shape.mjs";
import { brokerContext, buildAskRecord, holdIntake, holdsFiling, intakeLine, localLayer, permissionSignalText, readIntake, unattendedFor } from "./permissions.mjs";
import { answerFiling, readFiling } from "./filings.mjs";
import { repoSlug } from "../state.mjs";
import { VERSION } from "../skills.mjs";
import { answerTarget, answersFor, checkAnswer } from "./answer-target.mjs";
import { literalCommand } from "../broker.mjs";
import { pendingHint } from "../explain.mjs";
import { permissionBrief } from "./supervisor-brief.mjs";
import { activeSession, editSession, readSession } from "../supervisor-session.mjs";
import { rolePolicy } from "../policy.mjs";
import { parseTarget, resolveProvider, roleProviders } from "../providers.mjs";
import { providerFor } from "../providers/index.mjs";
import { runtimeGates } from "./admit.mjs";
import { loadOf, pickProvider } from "./balancer.mjs";
import { describeDecision, openDecisions } from "./decisions.mjs";
import { languageRule, timeZoneRule } from "./language-rule.mjs";
import { emitNotify } from "../notify.mjs";
import { clearAuthorizedAgent, isAuthorizedAgent, readMode, supervisorModeOf } from "../supervisor-mode.mjs";
import { buildSupervisorPanel, evaluateSupervisor, formatEventLines, idleAckSupervisor } from "./supervisor.mjs";
import { engineState } from "./state/index.mjs";
import { readWatch } from "./watch.mjs";
import { toPaseo } from "./models.mjs";
import { isEngineQuotaDispatchPause, profileProviders, readUsage } from "./quota.mjs";
import { activeDispatchPause } from "./work-stops.mjs";
import { assistantQuotaRejection, quotaRejection, recordQuotaRejection, recoveryProviderStatus } from "./recovery.mjs";
import { ACTIVE_STATES, listRuns } from "./runs.mjs";
import { enqueue, permissionKey } from "./signals.mjs";
import { brokerTarget } from "./broker-target.mjs";
import {
  BRIEF_RETRY_BASE_MS,
  BRIEF_RETRY_MAX,
  briefQueueOf,
  cleanStaleQueue,
  clearBriefs,
  createSupervisorStep,
  drainDueQueueStep,
  handleQuietPeriod,
  sendNewBriefStep,
} from "./supervisor-brief.mjs";

export { BRIEF_RETRY_BASE_MS, BRIEF_RETRY_MAX };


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

// The quiet period: `{ until, reason, provider }` while the provider the supervisor runs on is out of quota or paused, else null.
// The supervisor runs on its agent's provider; with no agent of the engine's, on the first available candidate, so
// the period holds only while every candidate is unavailable. A claiming session is the maintainer's chat and is never
// quiet. `until` (ISO or null) is the end of the latest known pause or quota reset of the provider (the earliest such end
// across candidates); null when an end is unknown. `reason` is "paused" when a pause is in force, else "exhausted".
// `provider` is the base provider name of the one checked target, else null.
export function supervisorQuiet(engine, lock, now = engine.now(), { agentGone = false } = {}) {
  if (activeSession(engine.dir, now)?.paseoAgentId) return null;
  // The engine's own quota pause (every provider of the profile is out of quota) holds the supervisor too.
  const enginePause = activeDispatchPause(engine.store);
  if (isEngineQuotaDispatchPause(enginePause)) return { until: typeof enginePause.until === "string" ? enginePause.until : null, reason: "paused", provider: null };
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
  const provider = targets.length === 1 ? parseTarget(targets[0]).provider || null : null;
  return { until, reason: paused ? "paused" : "exhausted", provider };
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
//
// The start mode of a new supervisor agent: the provider adapter's `supervisorMode`, else `accept-edits`.
function supervisorMode(provider) {
  return providerFor(parseTarget(provider).provider)?.supervisorMode ?? "accept-edits";
}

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
  return { provider, model, effort, switched, why, paseo: toPaseo(provider, model, effort), mode: supervisorMode(provider) };
}

// The choice for a replacement supervisor: the provider its predecessor ran on while the profile still lists it (the
// supervisor keeps its model), else the profile's.
export function pinnedChoice(config, provider) {
  const primary = supervisorChoice(config);
  if (!provider || provider === primary.provider || !supervisorCandidates(config).includes(provider)) return primary;
  const { model, effort } = middleTier(config, provider);
  return { provider, model, effort, switched: true, why: null, paseo: toPaseo(provider, model, effort), mode: supervisorMode(provider) };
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

export function pauseNotice(pause, liveRuns = 0) {
  if (!pause) return null;
  const why = pause.reason ? `: ${pause.reason}` : "";
  if (pause.hard) return `Engine state: off (hard off since ${pause.at} by ${pause.by}${why}). Never resume the engine yourself; only the maintainer resumes.`;
  if (pause.noNew) return `Engine state: no new work (finishing in-flight${liveRuns > 0 ? `, ${liveRuns} ${liveRuns === 1 ? "run" : "runs"} active` : ""}, by ${pause.by}${why}). Never resume the engine yourself; only the maintainer resumes.`;
  if (liveRuns > 0) return `Engine state: draining (${liveRuns} ${liveRuns === 1 ? "run" : "runs"} left, by ${pause.by}${why}). Never resume the engine yourself; only the maintainer resumes.`;
  return `Engine state: off (since ${pause.at} by ${pause.by}${why}). Never resume the engine yourself; only the maintainer resumes.`;
}

// The brief: engine off/draining notice (if any), rules in force, then each decision on its own paragraph.
export function supervisorBrief({ repo, rules = [], decisions = [], pause = null, liveRuns = 0, facts = null, fresh = [], events = [], mode = "autopilot", language = "en", submitLanguage = "en", timeZone, authorized = true }) {
  const notice = pauseNotice(pause, liveRuns);
  const isNew = new Set(fresh);
  return [
    `APM decisions for ${repo}.`,
    languageRule({ submit: { language: submitLanguage }, report: { language } }),
    timeZoneRule({ report: { timeZone } }),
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
        ? `The supervisor is in autopilot (the mode switch), but this session has no autopilot rights. Never run \`apm-flow supervisor approve\`, \`allow\` or \`answer\`: the broker refuses them. You may recommend on a decision card with \`apm-flow decide recommend <id> <option> --why <text>\` (in ${language}, report.language) and notify the maintainer. Tell the maintainer to give rights: click Create new supervisor or Autopilot on the APM board, or run \`apm-flow supervisor mode autopilot --authorize\`.`
        : "The supervisor is in autopilot (the mode switch): the maintainer is away. Answer a stalled decision (retry or hold) with its apm-flow decide line in the repository's checkout; the engine applies it. Follow the unattended section of the apm-supervisor skill for permissions, qualified PR approvals and quota: stop at quota (the engine pauses itself), and tell the maintainer only what is important. A maintainer-only decision (a model change, or a worker's question, kind ask) you cannot answer: recommend an option with `apm-flow decide recommend <id> <option> --why <text>` (in " + language + ", report.language) and notify the maintainer.",
  ].join("\n\n");
}

// The first prompt of a new supervisor agent: its role, then the brief.
export function supervisorPrompt({ repo, root, rules, decisions, pause = null, liveRuns = 0, facts = null, fresh = [], events = [], mode = "autopilot", language = "en", submitLanguage = "en", timeZone, authorized }) {
  return [
    `You are the APM supervisor for ${repo}, working in ${root}. Use the apm-supervisor skill.`,
    "The APM engine runs the delivery loop: it starts every worker, collects and publishes their reports, routes them and fills capacity. You start no worker and post no report. You answer the engine's decision requests with `apm-flow decide` (or recommend one with `apm-flow decide recommend`), talk with the maintainer, and record their standing instructions with `apm-flow rules add`. Run each command as its own shell call.",
    supervisorBrief({ repo, rules, decisions, pause, liveRuns, facts, fresh, events, mode, language, submitLanguage, timeZone, authorized }),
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
function namesGated(req) {
  const prep = prepare(cmdOf(req), {});
  return Boolean(prep) && [...prep.parts, ...prep.extras].some((p) => {
    const [cmd, sub] = apmFlowCommand(p.words.join(" ")) ?? [];
    return cmd === "supervisor" && (sub === "approve" || sub === "allow" || sub === "answer");
  });
}

function autopilotDeny(engine, { supMode, authorized, agentId }, q) {
  if (supMode !== "autopilot" || !namesGated(q)) return null;
  const bound = readMode(engine.dir)?.authorizedAgentId ?? null;
  if (!authorized) {
    const message = `APM denied this for the supervisor (rule autopilot-unauthorized). This session (agent ${agentId}) has no autopilot rights; the authorized agent is ${bound ?? "none"}. Do not run supervisor approve, allow or answer. Recommend with \`apm-flow decide recommend\` and notify the maintainer. The maintainer gives rights with Create new supervisor or Autopilot on the board, or with \`apm-flow supervisor mode autopilot --authorize\`.`;
    return { decision: "deny", rule: "autopilot-unauthorized", subject: cmdOf(q), response: { behavior: "deny", message } };
  }
  const rule = hasShellMeta(cmdOf(q)) ? "autopilot-shell-meta" : "autopilot-form";
  const message = rule === "autopilot-shell-meta" ? AUTOPILOT_SHELL_META_MESSAGE : AUTOPILOT_FORM_MESSAGE;
  return { decision: "deny", rule, subject: cmdOf(q), response: { behavior: "deny", message } };
}

// The bound autopilot supervisor files an ordinary inline intake issue with no maintainer card. The broker decides
// first, so Tier 0, the whole-line checks, grants and the maintainer's configured rules (tier 1) still win. Only the
// kit's own intake-file wait (tier 2) on a single-unit line that matches `intake-file inline` becomes an approval.
// The same holds for `--file <path>` (`intake-file local`) when the engine reads the draft inside the checkout and the
// draft holds no `Epic` label and no `items`: the card exists to show such a draft, and an epic keeps it.
const isEpicDraft = (draft) => "items" in draft || (Array.isArray(draft.labels) ? draft.labels : [draft.labels]).some((l) => typeof l === "string" && /^epic$/i.test(l.trim()));
function localDraftIsPlain(q, provider, root) {
  const line = intakeLine(normalize(q, provider).command ?? "");
  const { draft, error } = readIntake(line, root, root ? repoSlug(root) : null);
  return !error && !isEpicDraft(draft);
}
function autopilotIntake(d, q, provider, ctx, root) {
  if (d.decision !== "pending" || d.rule !== "rule:intake-file" || d.held !== "intake-file" || d.tier !== 2) return d;
  const req = normalize(q, provider);
  const units = req.kind === "command" ? unitsOf(req, ctx) : [];
  if (units.length !== 1) return d;
  const inline = matches("intake-file inline", units[0]);
  if (!inline && !(matches("intake-file local", units[0]) && localDraftIsPlain(q, provider, root))) return d;
  return { decision: "approve", rule: "autopilot-intake", subject: d.subject, response: { behavior: "allow", ...actionFor(q, "allow") } };
}

function supervisorDecider(engine, { supMode, authorized, agentId, running, provider }) {
  const grants = localLayer(engine);
  const basePolicy = rolePolicy(engine.config, "supervisor");
  const effectivePolicy = supMode === "copilot" ? { ...basePolicy, caps: basePolicy.caps.filter((c) => c === "read" || c === "gh-read") } : basePolicy;
  const ctx = {
    ...brokerContext(engine.config, { role: "supervisor", provider, cwd: null, state: engine.dir }),
    unattended: unattendedFor(engine, { role: "supervisor", run: null }),
  };
  return (q) => {
    if (authorized && isAutopilotGated(q)) {
      // A Tier 0 invariant and the user's own decisions (tier 1: an entry, a grant, a rule) still come first.
      const first = decide({ run: { role: "supervisor", provider: running }, policy: effectivePolicy, grants, request: q, ctx });
      if (first.tier <= 1 || first.decision !== "pending" || first.userAsk) return first;
      if (first.rule === "manifest:supervisor answer" && !ordinaryAnswer(engine, cmdOf(q))) return first;
      return { decision: "approve", rule: "autopilot-authorized", subject: cmdOf(q), response: { behavior: "allow" } };
    }
    const denied = autopilotDeny(engine, { supMode, authorized, agentId }, q);
    if (denied) return denied;
    const policy = supMode === "copilot" && isCopilotAllowed(q) ? basePolicy : effectivePolicy;
    const d = decide({
      run: { role: "supervisor", provider: running },
      policy,
      grants,
      request: q,
      ctx,
    });
    return authorized ? autopilotIntake(d, q, running, ctx, engine.config?.root ?? null) : d;
  };
}

// An supervisor agent the engine runs (labelled apm.role=supervisor) has no run record, so reconcile never brokers its
// permission requests. They are brokered here under the supervisor policy (`read`, `gh-read`, `gh-write`, `state`), so a
// headless supervisor can run `apm-flow decide` and `apm-flow rules add` without the maintainer approving each one; what
// the broker leaves pending queues a `permission` signal. A maintainer's own claiming session is never brokered: it is
// their chat. The decisions are kept in supervisor-session.json (`permissions`: { agentId, seen }) so a request is decided once.
// Returns how many requests are still pending.
const GRANT_MS = 24 * 60 * 60 * 1000;

function updateCards(engine, change) {
  editSession(engine.dir, change, engine.now(), 20);
}

// Reserve a literal line before the asynchronous send. Only the sender can release it.
function claimCommand(engine, agentId, q, command, d) {
  if (!command) return null;
  let id;
  updateCards(engine, (cur) => {
    if (!isAuthorizedAgent(engine.dir, agentId)) return;
    const cards = cur?.asyncCards ?? {};
    const matchesLine = (c) => c.agentId === agentId && c.command === command;
    const keys = Object.keys(cards);
    id = keys.find((key) => matchesLine(cards[key]) && (cards[key].claim === q.id || cards[key].used === q.id));
    if (id || Object.hasOwn(cards, q.id)) return;
    id = keys.find((key) => matchesLine(cards[key]) && cards[key].expires > engine.now() && !cards[key].claim);
    if (!id) return;
    return { ...cur, asyncCards: { ...cards, [id]: { ...cards[id], claim: q.id } } };
  });
  if (!id) return null;
  return {
    ...d, decision: "approve", rule: "supervisor-once", response: { behavior: "allow", ...actionFor(q, "allow") },
    finishClaim(sent) {
      try {
        updateCards(engine, (cur) => {
          const card = cur.asyncCards?.[id];
          if (card?.claim !== q.id) return;
          const next = { ...card, claim: null };
          if (sent || cur.permissions?.seen?.[q.id] === "approve") {
            next.expires = null;
            next.used = q.id;
          }
          return { ...cur, asyncCards: { ...cur.asyncCards, [id]: next } };
        });
      } catch (error) {
        if (error.code !== "BUSY") throw error;
        // The durable claim still reserves this ID. A later pass can replay it.
        ignore("supervisor grant settlement is busy", error);
      }
    },
  };
}

function holdRequest(engine, { agentId, provider, now }, q, d) {
  const command = literalCommand(q, provider);
  const held = d.held ?? "supervisor-async";
  const ask = { ...buildAskRecord(q, { ...d, held }, provider, now), async: true, pattern: null };
  if (command) ask.subject = command;
  let card;
  updateCards(engine, (cur) => {
    card = cur?.asyncCards?.[q.id];
    if (card) return;
    const hint = command ? pendingHint(d, command, q, provider, "supervisor") : "";
    const message = `Request ${q.id} is on hold. The maintainer will answer later. Continue your other work. ${hint}`.trim();
    card = { agentId, ask, command, response: { behavior: "deny", ...actionFor(q, "deny"), message } };
    return { ...cur, asyncCards: { ...cur?.asyncCards, [q.id]: card } };
  });
  if (!card.answer) enqueue(engineState(engine), {
    key: permissionKey("supervisor", q.id), kind: "permission", ref: null,
    text: permissionSignalText("the supervisor", q, card.ask),
  }, now);
  return { ...d, held: card.ask.held, async: true, decision: "deny", response: card.response };
}

export async function brokerSupervisor(engine, found, backend) {
  const supMode = supervisorModeOf(engine.config, engine.dir);
  if (supMode === "idle") return 0;
  const requests = (found.view.requests || []).filter((q) => q?.id);
  const listed = Array.isArray(found.view.requests);
  if (found.view.labels?.["apm.role"] !== "supervisor" || (!requests.length && !listed)) return found.view.pendingPermissions ?? 0;
  const now = engine.now();
  const agentId = found.handle.agentId;
  const lock = readSession(engine.dir);
  const initialSeen = lock?.permissions?.agentId === agentId ? { ...lock.permissions.seen } : {};
  // With no listed request, every seen one is gone (answered, in Paseo itself or here, or its turn was cancelled).
  if (!requests.length && !Object.keys(initialSeen).length) return found.view.pendingPermissions ?? 0;
  // The provider the agent runs on (after a fallback it is not the configured one); unknown reads its requests by every adapter's tool names.
  const running = lock?.agent?.agentId === agentId ? lock.agent.provider ?? null : null;
  const provider = running || engine.config.supervisor?.provider || supervisorChoice(engine.config).provider;
  const authorized = supMode === "autopilot" && isAuthorizedAgent(engine.dir, agentId);
  const decideCard = supervisorDecider(engine, { supMode, authorized, agentId, running, provider });
  // A filing that needs the card is held by the engine and answered at once: the supervisor session never waits on it
  // (a pending ask blocks the whole session). The synthetic target has no run: the record is keyed by "supervisor".
  const target = { run: "supervisor", role: "supervisor", provider: running, model: null, ref: null, cwd: engine.config?.root ?? null };
  const decideSup = (q) => {
    const d = decideCard(q);
    return holdsFiling(d) ? holdIntake(engine, target, q, d, now) : d;
  };
  const appendEvent = (q, d, again) => {
    const subject = d.decision === "deny" && !d.filing && !d.async ? normalizeDenialShape(normalize(q, running), d) : d.subject;
    engineState(engine).events.append({ kind: "permission", run: null, role: "supervisor", provider, agentId, request: q.id, decision: d.decision, rule: d.rule, tier: d.tier ?? null, subject, ...(d.held ? { held: d.held } : {}), ...(d.async ? { async: true } : {}), ...(again ? { again: true } : {}) }, now);
  };
  return brokerTarget(engine, {
    handle: found.handle,
    askWhere: { root: engine.config?.root },
    initial: { permissions: initialSeen, asks: null },
    // Pending or decided: an id the agent no longer lists is gone for good (Paseo does not list an answered request again).
    goneHeld: true,
    alwaysMerge: true,
    keepSupervisorOnAsk: false,
    logAgainBeforeSend: true,
    now: () => now,
    signal: {
      key: (id) => permissionKey("supervisor", id),
      text: (q, d) => permissionSignalText("the supervisor", q, d),
      ref: null,
    },
    read: () => {
      const latestLock = readSession(engine.dir);
      const latestPerms = latestLock?.permissions?.agentId === agentId ? latestLock.permissions : null;
      return { permissions: { ...initialSeen, ...(latestPerms?.seen || {}) }, asks: latestPerms?.asks ?? null };
    },
    decide: decideSup,
    decideFirst: async (q) => {
      const command = authorized ? literalCommand(q, running) : null;
      let d = decideSup(q);
      if (authorized && d.decision === "pending" && d.rule === "manifest:supervisor answer" && d.held === "admin-ask" &&
          !d.userAsk && await screenshotAnswer(engine, command, backend) && isAuthorizedAgent(engine.dir, agentId)) {
        d = { decision: "approve", rule: "autopilot-screenshot", subject: d.subject, response: { behavior: "allow", ...actionFor(q, "allow") } };
      }
      if (authorized && d.decision === "pending" && !holdsFiling(d)) {
        const grant = claimCommand(engine, agentId, q, command, d);
        d = grant ?? holdRequest(engine, { agentId, provider: running, now }, q, d);
      }
      appendEvent(q, d, false);
      return d;
    },
    onAgainSent: (q, d) => appendEvent(q, d, true),
    buildAsk: (q, d, existing, where) => buildAskRecord(q, d, running, now, existing, where),
    merge: (apply) => {
      editSession(engine.dir, (cur) => {
        const curPerms = cur?.permissions?.agentId === agentId ? cur.permissions : { agentId, seen: {}, asks: {} };
        const { permissions: nextSeen, asks: nextAsks } = apply(curPerms.seen, curPerms.asks);
        const asyncCards = { ...cur?.asyncCards };
        for (const [id, card] of Object.entries(asyncCards)) {
          if (card.agentId === agentId && card.claim && nextSeen[card.claim] === "approve") {
            asyncCards[id] = { ...card, used: card.claim, claim: null, expires: null };
          }
        }
        return { ...cur, ...(cur?.asyncCards ? { asyncCards } : {}), permissions: { agentId, seen: nextSeen, asks: nextAsks } };
      }, now);
    },
    result: (left) => left,
  }, found.view, backend);
}

// The maintainer's answer to a request the supervisor left pending (`engine permission supervisor <request> deny|once|always`,
// or the board): the response goes to the supervisor's agent, the request is marked settled in supervisor-session.json, and
// "always" writes a grant for the supervisor role.
function answerHeldRequest(engine, request, answer, opts) {
  const now = engine.now();
  let card, answers;
  updateCards(engine, (cur) => {
    card = cur?.asyncCards?.[request];
    if (!card || card.answer) throw Object.assign(new Error(`the supervisor has no pending request ${request}`), { code: "NOT_PENDING" });
    answers = answersFor(card.ask, answer, opts.answers);
    const subject = card.command ?? card.ask.subject;
    const allowed = answer !== "deny" && !answers;
    let text = `The maintainer denied ${subject}. ${opts.note ?? ""}`.trim();
    if (answers) text = `The maintainer answered request ${request}. ${JSON.stringify(answers)}`;
    if (allowed) {
      const retry = card.command ? "Run it again now if you still need it." : "This approval gives no retry permission.";
      text = `The maintainer allowed ${subject}. ${retry}`;
    }
    const brief = permissionBrief(card.agentId, request, text, now);
    const expires = allowed && card.command ? now + GRANT_MS : null;
    const asyncCards = { ...cur.asyncCards, [request]: { ...card, answer, answers, expires } };
    if (answer === "deny" && card.command) {
      for (const [id, other] of Object.entries(asyncCards)) {
        if (other.agentId === card.agentId && other.command === card.command && other.expires) {
          asyncCards[id] = { ...other, expires: null };
        }
      }
    }
    return { ...cur, asyncCards,
      briefQueue: [...briefQueueOf(cur), brief] };
  });
  const result = { request, answer, ...(answers ? { answers } : {}), grant: null };
  engineState(engine).events.append({ kind: "permission.answer", run: null, role: "supervisor", agentId: card.agentId,
    provider: card.ask.provider, rule: card.ask.rule, held: card.ask.held, subject: card.ask.subject, by: opts.by, async: true, ...result }, now);
  return result;
}

export async function answerSupervisorPermission(engine, requestId, answer, opts) {
  checkAnswer(answer);
  // A held filing is answered by the engine alone: no backend, and the supervisor session may be gone.
  const filing = readFiling(engineState(engine), "supervisor", requestId);
  if (filing) return answerFiling(engine, filing, answer, { by: opts.by, note: opts.note ?? null, draft: opts.draft ?? null });
  const session = readSession(engine.dir);
  if (Object.hasOwn(session?.asyncCards ?? {}, requestId)) return answerHeldRequest(engine, requestId, answer, opts);
  const perms = session?.permissions;
  if (perms?.seen?.[requestId] !== "pending") throw Object.assign(new Error(`the supervisor has no pending request ${requestId}`), { code: "NOT_PENDING" });
  // The supervisor's answerTarget() adapter: the record is supervisor-session.json (`seen` holds the decisions), "always"
  // writes a supervisor grant after a good send, and the event has no wait time.
  return answerTarget(engine, {
    ask: perms.asks?.[requestId] ?? null,
    handle: { kind: opts.backend.kind, agentId: perms.agentId },
    event: { run: null, role: "supervisor", agentId: perms.agentId, provider: perms.asks?.[requestId]?.provider ?? null },
    result: {},
    timed: false,
    denyTail: "Say so instead of working around it.",
    grantAfterSend: true,
    grant: (ask, by) => (engine.store ? engine.store.addGrant({ role: "supervisor", pattern: ask?.pattern || requestId, by, reason: "always allowed from the supervisor's request" }) : null),
    merge: (fn) => editSession(engine.dir, (cur) => {
      const p = cur?.permissions;
      const patch = fn({ permissions: p?.seen, asks: p?.asks, raw: cur });
      return patch ? { ...cur, permissions: { ...p, seen: patch.permissions ?? p?.seen, asks: patch.asks ?? p?.asks } } : cur;
    }, engine.now()),
  }, requestId, answer, opts);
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
// of age. 0 turns a trigger off. A record from another kit version (or from none) is always due: the new agent loads the
// installed skills.
function rotationDue(config, agent, now) {
  const maxBriefs = config.supervisor?.rotateAfterBriefs ?? 0;
  const maxHours = config.supervisor?.rotateAfterHours ?? 0;
  const age = Date.parse(agent.at);
  return agent.version !== VERSION || (maxBriefs > 0 && (agent.briefs ?? 0) >= maxBriefs) || (maxHours > 0 && Number.isFinite(age) && now - age >= maxHours * 3600_000);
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

// The agent a replacement continues: the bound agent of a continuation, else the engine's recorded one (read late: a
// rotation rewrites the record).
function priorAgentOf(ctx) {
  if (ctx.continuedFrom) {
    return ctx.lock?.agent?.agentId === ctx.continuedFrom
      ? ctx.lock.agent
      : { kind: ctx.backend.kind, agentId: ctx.continuedFrom };
  }
  return ctx.lock?.agent ?? ctx.lock?.previousAgent ?? null;
}

async function gateBriefSupervisor(engine, { snap, panel, enqueueJob }) {
  const backend = engine.backends?.[engine.launcher?.backend];
  if (!backend) return { done: true, result: null };
  const now = engine.now();
  const lock = readSession(engine.dir);
  const modeRec = readMode(engine.dir);
  const supMode = supervisorModeOf(engine.config, engine.dir);
  if (supMode === "idle") {
    // Idle acks what is live, so a later switch to copilot or autopilot starts with no backlog.
    if (snap || panel) idleAckSupervisor(engine, { panel: panel ?? buildSupervisorPanel(engine, snap, now), snap, now });
    return { done: true, result: await switchOff(engine, backend, lock, now) };
  }
  if (activeDispatchPause(engine.store)?.hard) return { done: true, result: { off: true, hardOff: true } };
  // editSession() returns { ok: false, busy: true } when another writer holds the lock: the write did not happen,
  // so the caller returns early and retries next tick instead of assuming the state was stored.
  const stored = (fn) => editSession(engine.dir, fn, now)?.ok !== false;
  return {
    done: false,
    ctx: {
      engine,
      backend,
      now,
      snap,
      panel,
      enqueueJob,
      modeRec,
      supMode,
      authorizePending: supMode === "autopilot" && Boolean(modeRec?.authorizePending),
      lock,
      stored,
      open: [],
      watch: null,
      fresh: [],
      watchDue: false,
      watchMark: null,
      supEval: null,
      supFresh: [],
      supEventLines: [],
      rotatedFrom: null,
      continuedFrom: null,
      found: null,
      currentProvider: null,
      quota: null,
      choice: null,
      dueQueue: [],
      pending: [],
      freshForNew: [],
      watchForNew: null,
      facts: null,
      rules: [],
      pause: null,
      liveRuns: 0,
      agentId: null,
      deliveryErrors: [],
      briefedIds: [],
      sentEventKeys: [],
      sentWatch: null,
      deliveredCount: 0,
      priorAgentOf,
      buildBrief: supervisorBrief,
      buildPrompt: supervisorPrompt,
      labels: supervisorLabels,
    },
  };
}

async function resetForAuthorizePending(ctx) {
  if (!ctx.authorizePending) return null;
  const { engine, backend, now } = ctx;
  // Maintainer clicked Autopilot / Start supervisor: archive any previous engine agent so the new Autopilot session
  // starts fresh and gets bound to `authorizedAgentId`.
  if (ctx.lock?.agent?.agentId) {
    const off = await switchOff(engine, backend, ctx.lock, now);
    if (off.waiting) return { result: { waiting: off.waiting } };
    ctx.lock = readSession(engine.dir);
  }
  // An agent found only by its label is the engine's too: archive it so exactly one new agent is bound. A maintainer's
  // claiming chat is never archived.
  const claimId = activeSession(engine.dir, now)?.paseoAgentId ?? null;
  for (const view of await backend.list({ labels: supervisorLabels(engine.repo) })) {
    if (view.archived || !view.handle?.agentId || view.handle.agentId === claimId) continue;
    await backend.archive(view.handle);
    // Like switchOff: the archived agent is the replacement's `previous`, so its idempotency key is new and a retried
    // create cannot hand back an agent archived here.
    if (editSession(engine.dir, (cur) => ({ ...(clearBriefs(cur)), agent: null, previousAgent: { kind: backend.kind, agentId: view.handle.agentId, provider: view.provider ?? cur?.agent?.provider ?? cur?.previousAgent?.provider ?? null } }), now)?.ok === false) {
      return { result: { waiting: view.handle.agentId } };
    }
  }
  ctx.lock = readSession(engine.dir);
  return null;
}

async function checkAgentGone(backend, lock) {
  // An agent that is archived is replaced (on another provider where its own has none), so its provider's quota is no wait.
  if (!lock?.agent?.agentId) return false;
  try {
    return !alive(await backend.status(lock.agent));
  } catch (error) {
    ignore("the supervisor's status is unknown: keep it, as the lookup below does", error);
    return false;
  }
}

async function evaluateAndCheckQuiet(ctx) {
  const { engine, backend, now, snap, panel, supMode, enqueueJob } = ctx;
  ctx.open = openDecisions(engineState(engine)).filter((decision) => (decision.notifySupervisor ?? decision.notifyOverseer) !== false);
  ctx.watch = readWatch(engineState(engine));
  const seen = new Set(ctx.lock?.watch?.keys || []);
  ctx.fresh = ctx.watch.facts.filter((f) => !seen.has(f.key)).map((f) => f.key);
  ctx.watchDue = Boolean(ctx.watch.at) && ctx.watch.digest !== (ctx.lock?.watch?.digest ?? null)
    && (ctx.fresh.length > 0 || (Boolean(ctx.lock?.watch?.at) && now - Date.parse(ctx.lock.watch.at) >= SUPERVISOR_CHECK_MS));
  const agentGone = await checkAgentGone(backend, ctx.lock);
  const quiet = supervisorQuiet(engine, ctx.lock, now, { agentGone });
  ctx.supEval = (snap || panel)
    ? evaluateSupervisor(engine, { panel: panel ?? buildSupervisorPanel(engine, snap, now), snap, mode: supMode, now, enqueueJob, quiet })
    : null;
  if (quiet) return handleQuietPeriod(ctx);
  ctx.supFresh = ctx.supEval
    ? ctx.supEval.fresh.filter((x) => x.kind !== "decision" && !(x.kind === "review" && ctx.supEval.queuedReverify.includes(x.fact?.pr)))
    : [];
  ctx.supEventLines = ctx.supEval ? formatEventLines(ctx.supFresh, ctx.supEval.state.ledger) : [];
  return null;
}

function rotatedFromOf(ctx) {
  if (ctx.supMode !== "autopilot" || ctx.authorizePending || ctx.lock?.agent) return null;
  const prev = ctx.lock?.previousAgent;
  return prev?.rotated && ctx.modeRec?.authorizedAgentId === prev.agentId ? prev.agentId : null;
}

function needsSuccessorRecord(ctx, bound) {
  if (!ctx.found || ctx.modeRec?.boundClaim || ctx.found.handle.agentId !== bound) return false;
  if (ctx.lock?.agent?.agentId === bound) return false;
  const prev = ctx.lock?.previousAgent;
  return !(prev?.rotated && prev.agentId === bound);
}

async function resolveAutopilotBinding(ctx) {
  const { engine, backend, now, modeRec, stored } = ctx;
  // A rotation archived the bound agent but its replacement is not created yet: the rights move to that replacement.
  ctx.rotatedFrom = rotatedFromOf(ctx);
  // Autopilot briefs only the bound agent (findSupervisor). A bound agent that is archived or missing, with no rotation
  // under way, is continued: the engine forks its conversation into one successor that takes the rights (no click).
  if (ctx.supMode !== "autopilot" || ctx.authorizePending) return null;
  ctx.found = await findSupervisor(engine, backend, now);
  const bound = modeRec?.authorizedAgentId ?? null;
  if (!bound) {
    // Nothing is bound (a switch from idle without --authorize): tell the maintainer once; the engine creates no agent.
    if (!modeRec?.reauthNotified && clearAuthorizedAgent(engine.dir, { notified: true, now })) {
      emitNotify(engine.config, "supervisor.reauth-needed", {}, { dir: engine.dir, now, repo: engine.repo });
    }
    return null;
  }
  if (!ctx.found && !ctx.rotatedFrom) {
    ctx.continuedFrom = bound;
    return null;
  }
  if (needsSuccessorRecord(ctx, bound)) {
    // The bound agent is a successor whose session write was refused or lost after the rights moved: record it, so its
    // rotation, brief count, provider quota and quiet period apply.
    if (!stored((cur) => ({ ...(cur || {}), agent: { kind: backend.kind, agentId: bound, provider: ctx.found.view.provider ?? null, at: new Date(now).toISOString(), briefs: 0, version: VERSION } }))) {
      return { result: { waiting: bound } };
    }
    ctx.lock = readSession(engine.dir);
  }
  return null;
}

function hasAnyDueWork(ctx) {
  const agentId = ctx.found?.handle.agentId ?? ctx.lock?.agent?.agentId;
  return Boolean(ctx.open.length || ctx.watchDue || ctx.supFresh.length || ctx.authorizePending || briefQueueOf(ctx.lock).some((q) => q.agentId === agentId));
}

async function archivePendingRotated(ctx) {
  // A rotation recorded the agent as rotated but its archive failed: archive it now and start the replacement.
  const rotatedAway = !ctx.lock?.agent && ctx.lock?.previousAgent?.rotated ? ctx.lock.previousAgent : null;
  if (ctx.found && rotatedAway && ctx.found.handle.agentId === rotatedAway.agentId) {
    await archiveAgent(ctx.engine, ctx.backend, rotatedAway);
    ctx.found = null;
  }
}

function discardStaleAnswers(ctx) {
  const bound = ctx.modeRec?.authorizedAgentId;
  const stale = (q) => q.permission && q.agentId !== bound;
  if (briefQueueOf(ctx.lock).some(stale)) {
    if (!ctx.stored((cur) => ({ ...cur, briefQueue: briefQueueOf(cur).filter((q) => !stale(q)) }))) return { result: { waiting: bound ?? null } };
    ctx.lock = readSession(ctx.engine.dir);
  }
  return null;
}

async function findAndBrokerStep(ctx) {
  const reset = await resetForAuthorizePending(ctx);
  if (reset) return reset;
  const stale = discardStaleAnswers(ctx);
  if (stale) return stale;
  const quiet = await evaluateAndCheckQuiet(ctx);
  if (quiet) return quiet;
  const binding = await resolveAutopilotBinding(ctx);
  if (binding) return binding;
  if (!hasAnyDueWork(ctx) && !(ctx.supMode === "autopilot" && ctx.found?.view.requests?.length)) return { result: null };
  ctx.watchMark = ctx.watchDue ? { digest: ctx.watch.digest, keys: ctx.watch.facts.map((f) => f.key), at: new Date(ctx.now).toISOString() } : null;
  if (ctx.supMode !== "autopilot" && !ctx.authorizePending) ctx.found = await findSupervisor(ctx.engine, ctx.backend, ctx.now);
  // In autopilot with nothing bound, never create an agent without the maintainer's click: wait (the maintainer was
  // told above).
  if (ctx.supMode === "autopilot" && !ctx.found && !ctx.authorizePending && !ctx.rotatedFrom && !ctx.continuedFrom) {
    return { result: { waiting: null, needsReauth: true } };
  }
  await archivePendingRotated(ctx);
  if (ctx.found) ctx.found.view = { ...ctx.found.view, pendingPermissions: await brokerSupervisor(ctx.engine, ctx.found, ctx.backend) };
  return null;
}

function shouldRotateOwn(ctx, own) {
  const { engine, found, lock, supMode, modeRec, open, watchDue, supFresh, now } = ctx;
  if (!own || busy(found.view) || briefQueueOf(lock).some((q) => q.agentId === own.agentId)) return false;
  if (!rotationDue(engine.config, own, now)) return false;
  if (supMode === "autopilot" && modeRec?.authorizedAgentId !== own.agentId) return false;
  const hasDueWork = open.some((d) => d.briefed?.agentId !== own.agentId) || watchDue || supFresh.length > 0;
  return hasDueWork && supervisorAvailability(engine, now)(pinnedChoice(engine.config, own.provider ?? null).provider);
}

async function rotateAndCleanQueueStep(ctx) {
  const cleaned = cleanStaleQueue(ctx);
  if (cleaned) return cleaned;
  // Rotation: the engine's own idle agent, over a limit, is replaced by a fresh one when a brief is due. A maintainer's
  // claiming session, a busy agent and an unavailable provider keep the agent as it is. In autopilot only the bound agent
  // rotates: an unbound one has no rights to hand on, and the engine creates no agent there without the maintainer's click.
  // The record (agent: null, previousAgent rotated) is written before the archive, so a refused write changes nothing and a
  // failed archive is retried above.
  const { engine, backend, found, lock, now, supMode } = ctx;
  const own = found && !found.isClaim && lock?.agent?.agentId === found.handle.agentId ? lock.agent : null;
  if (shouldRotateOwn(ctx, own)) {
    if (editSession(engine.dir, (cur) => ({ ...(clearBriefs(cur)), agent: null, previousAgent: { ...own, rotated: true } }), now)?.ok === false) {
      return { result: { waiting: own.agentId } };
    }
    ctx.lock = readSession(engine.dir);
    if (supMode === "autopilot") ctx.rotatedFrom = own.agentId;
    await archiveAgent(engine, backend, own);
    ctx.found = null;
  }
  // A replacement made by a rotation starts empty: the watch facts always go in its first prompt, all of them new to it.
  if (!ctx.found && Boolean(ctx.lock?.previousAgent?.rotated) && !ctx.lock?.agent) {
    ctx.watchMark ??= { digest: ctx.watch.digest ?? null, keys: ctx.watch.facts.map((f) => f.key), at: new Date(now).toISOString() };
    ctx.fresh = ctx.watch.facts.map((f) => f.key);
  }
  return null;
}

function detectTurnQuotaRejection(currentProvider, found, turn, priorQuota, now) {
  return quotaRejection(currentProvider, found.view.lastFailure, found.view.updatedAt, now, priorQuota?.failures)
    ?? quotaRejection(currentProvider, found.view.lastError, found.view.updatedAt, now, priorQuota?.failures)
    ?? assistantQuotaRejection(currentProvider, turn, { suspension: { failedTurn: priorQuota?.turn }, quotaRecoveries: priorQuota?.failures ?? 0 }, now);
}

function currentAgentProvider(found, lock) {
  return found && !found.isClaim && lock?.agent?.agentId === found.handle.agentId
    ? lock.agent.provider ?? null
    : null;
}

function turnKeyOf(turn, view) {
  return turn?.id ?? turn?.at ?? view.lastFailure?.turnId ?? view.updatedAt ?? null;
}

async function refreshAgentQuota(ctx) {
  const { engine, backend, found, lock, now, stored } = ctx;
  ctx.currentProvider = currentAgentProvider(found, lock);
  const priorQuota = lock?.quota?.agentId === found?.handle.agentId ? lock?.quota : null;
  ctx.quota = priorQuota;
  if (!ctx.currentProvider || busy(found.view)) return null;
  const turn = await backend.lastTurn(found.handle);
  const turnKey = turnKeyOf(turn, found.view);
  if (!turnKey || turnKey === priorQuota?.turn) return null;
  const rejected = detectTurnQuotaRejection(ctx.currentProvider, found, turn, priorQuota, now);
  if (rejected) {
    recordQuotaRejection(engine.dir, rejected, now);
    const nextQuota = { ...rejected, turn: turnKey, agentId: found.handle.agentId, observedAt: new Date(now).toISOString() };
    ctx.quota = nextQuota;
    if (!stored((cur) => ({ ...cur, quota: nextQuota }))) return { result: { waiting: found.handle.agentId } };
    return null;
  }
  if (priorQuota) {
    ctx.quota = null;
    if (!stored((cur) => ({ ...cur, quota: null }))) return { result: { waiting: found.handle.agentId } };
  }
  return null;
}

function selectNewSupervisorChoice(ctx, available) {
  const { engine, found, now } = ctx;
  // A new supervisor keeps its predecessor's provider while that is available; with none to keep, the balancer (when on) picks.
  const previousProvider = priorAgentOf(ctx)?.provider ?? null;
  const pinned = pinnedChoice(engine.config, previousProvider);
  const keepsPrevious = Boolean(previousProvider) && pinned.provider === previousProvider && available(previousProvider);
  const balance = !found && !keepsPrevious && engine.config.balancer?.enabled
    ? { usage: readUsage(engineState(engine)), load: loadOf(listRuns(engineState(engine))), now }
    : null;
  return !found && !keepsPrevious && (balance || !available(pinned.provider))
    ? supervisorChoice(engine.config, { available, balance })
    : pinned;
}

function computePendingWork(ctx) {
  const { found, lock, now, open, supFresh, watchMark, quota } = ctx;
  const queue = briefQueueOf(lock);
  const queueForAgent = found ? queue.filter((q) => q.agentId === found.handle.agentId) : [];
  ctx.dueQueue = found ? queueForAgent.filter((q) => q.nextAt == null || now >= Date.parse(q.nextAt)) : [];
  const queuedIds = new Set(queueForAgent.flatMap((q) => q.ids ?? []));
  const queuedEvents = new Set(queueForAgent.flatMap((q) => q.events ?? []));
  const queuedWatch = queueForAgent.some((q) => q.watch);
  ctx.pending = !found ? open : open.filter((d) => !queuedIds.has(d.id)
    && (d.briefed?.agentId !== found.handle.agentId || (quota && d.briefed.at <= quota.observedAt)));
  ctx.freshForNew = supFresh.filter((x) => !queuedEvents.has(x.key));
  ctx.watchForNew = watchMark && !queuedWatch ? watchMark : null;
  return queueForAgent;
}

function hasExistingWork(ctx) {
  return Boolean(ctx.dueQueue.length || ctx.pending.length || ctx.watchForNew || ctx.freshForNew.length || ctx.authorizePending);
}

async function prepareBriefStep(ctx) {
  const quotaWait = await refreshAgentQuota(ctx);
  if (quotaWait) return quotaWait;
  const { engine, found, now, watchMark, supFresh, authorizePending, currentProvider } = ctx;
  const available = supervisorAvailability(engine, now);
  ctx.choice = selectNewSupervisorChoice(ctx, available);
  const queueForAgent = computePendingWork(ctx);
  if (!found && !ctx.pending.length && !watchMark && !supFresh.length && !authorizePending) return { result: null };
  if (found && !hasExistingWork(ctx)) {
    return { result: queueForAgent.length ? { waiting: found.handle.agentId } : null };
  }
  ctx.facts = watchMark ? ctx.watch.facts : null;
  // Quota is a wait in place: the brief goes out again once the supervisor's provider has quota. A busy agent
  // waits too: no queued retry and no new brief goes out while it is busy.
  if (found && (busy(found.view) || (currentProvider && !available(currentProvider)))) {
    return { result: { waiting: found.handle.agentId } };
  }
  if (!found && !available(ctx.choice.provider)) return { result: { waiting: null } };
  ctx.rules = activeRules(engine.store);
  ctx.pause = activeDispatchPause(engine.store);
  ctx.liveRuns = ctx.pause ? listRuns(engineState(engine)).filter((r) => ACTIVE_STATES.includes(r.state)).length : 0;
  return null;
}

export async function briefSupervisor(engine, { snap = null, panel = null, enqueueJob = null } = {}) {
  const gate = await gateBriefSupervisor(engine, { snap, panel, enqueueJob });
  if (gate.done) return gate.result;
  const ctx = gate.ctx;
  const brokered = await findAndBrokerStep(ctx);
  if (brokered) return brokered.result;
  const rotated = await rotateAndCleanQueueStep(ctx);
  if (rotated) return rotated.result;
  const planned = await prepareBriefStep(ctx);
  if (planned) return planned.result;
  if (!ctx.found) return createSupervisorStep(ctx);
  const drained = await drainDueQueueStep(ctx);
  if (drained) return drained.result;
  return sendNewBriefStep(ctx);
}

