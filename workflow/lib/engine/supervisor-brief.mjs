// Supervisor brief queue, delivery-outcome handling, and new-agent creation steps for briefSupervisor.
import { firstLine } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { parseTarget } from "../providers.mjs";
import { bindAuthorizedAgent, isAuthorizedAgent, transferAuthorizedAgent } from "../supervisor-mode.mjs";
import { dropClaimOf, readSession } from "../supervisor-session.mjs";
import { VERSION } from "../skills.mjs";
import { SUPERVISOR_KEY, SUPERVISOR_WORKSPACE_TITLE } from "./backend.mjs";
import { confineWorktree } from "./confine.mjs";
import { describeDecision, markBriefed } from "./decisions.mjs";
import { guidanceDeltaLines, guidanceHash, guidanceLines } from "./guidance-rule.mjs";
import { languageRule, timeZoneRule } from "./language-rule.mjs";
import { deliverMessage, messageId, quotaRejection, readyToSend, recordQuotaRejection } from "./recovery.mjs";
import { engineState } from "./state/index.mjs";
import { ackQuietPeriod, commitSupervisorDelivery, formatEventLines, markBriefEventsDead } from "./supervisor.mjs";

// Bounded per-brief retry: one failed brief never blocks the briefs after it. Constants only, no config keys.
export const BRIEF_RETRY_MAX = 5;
export const BRIEF_RETRY_BASE_MS = 60_000;

export const briefQueueOf = (lock) => (Array.isArray(lock?.briefQueue) ? lock.briefQueue : []);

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

function modeInstruction(mode, authorized, language) {
  if (mode === "copilot") {
    return `The maintainer set the supervisor to copilot (the mode switch): it only advises. Never answer a decision, the engine refuses it, and take no other action on the maintainer's behalf. Write your advice on each decision card with \`apm-flow decide recommend <id> <option> --why <text>\`, in ${language} (report.language), so the maintainer reads it on the card, and tell the maintainer where else they are stuck and what to do.`;
  }
  if (!authorized) {
    return `The supervisor is in autopilot (the mode switch), but this session has no autopilot rights. Never run \`apm-flow supervisor approve\`, \`allow\` or \`answer\`: the broker refuses them. You may recommend on a decision card with \`apm-flow decide recommend <id> <option> --why <text>\` (in ${language}, report.language) and notify the maintainer. Tell the maintainer to give rights: click Create new supervisor or Autopilot on the APM board, or run \`apm-flow supervisor mode autopilot --authorize\`.`;
  }
  return "The supervisor is in autopilot (the mode switch): the maintainer is away. Answer a stalled decision (retry or hold) with its apm-flow decide line in the repository's checkout; the engine applies it. Follow the unattended section of the apm-supervisor skill for permissions, qualified PR approvals and quota: stop at quota (the engine pauses itself), and tell the maintainer only what is important. A maintainer-only decision (a model change, or a worker's question, kind ask) you cannot answer: recommend an option with `apm-flow decide recommend <id> <option> --why <text>` (in " + language + ", report.language) and notify the maintainer.";
}

const LEGACY_CONTRACT_TESTS_GLOB = "test/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}";

function coreContractsNotice(pathsEmpty, testsEmpty, language = "en") {
  if (!pathsEmpty && !testsEmpty) return null;
  if (pathsEmpty && testsEmpty) {
    return `Core-contract gate: coreContracts.paths and coreContracts.tests are empty, so no files have path protection and no contract: tests are checked before Autopilot approves a PR. Include this notice in your report to the maintainer in ${language} (report.language), and note that setting coreContracts.paths and coreContracts.tests (use \`${LEGACY_CONTRACT_TESTS_GLOB}\` to restore the previous test/ coverage) in .github/apm/config.yml enables protection.`;
  }
  if (pathsEmpty) {
    return `Core-contract gate: coreContracts.paths is empty, so no files have path protection before Autopilot approves a PR (any configured coreContracts.tests globs still apply). Include this notice in your report to the maintainer in ${language} (report.language), and note that setting coreContracts.paths in .github/apm/config.yml enables path protection.`;
  }
  return `Core-contract gate: coreContracts.tests is empty, so no contract: tests are checked before Autopilot approves a PR. Include this notice in your report to the maintainer in ${language} (report.language), and note that setting coreContracts.tests (use \`${LEGACY_CONTRACT_TESTS_GLOB}\` to restore the previous test/ coverage) in .github/apm/config.yml enables contract-test protection.`;
}

function hasCoreContractGlobs(list) {
  return Array.isArray(list) && list.some((g) => typeof g === "string" && g.trim());
}

function briefWatchSections(facts, fresh) {
  if (!facts) return [];
  const isNew = new Set(fresh);
  const summary = facts.length
    ? `What the engine sees now (new since your last brief marked *):\n${facts.map((f) => `- ${isNew.has(f.key) ? "* " : ""}${f.text}`).join("\n")}`
    : "The engine sees nothing stuck.";
  return [
    summary,
    "Tell the maintainer where things stand: `apm-flow supervisor say --now <what runs> --stuck <what is stuck and why> --needs <what they need to do, with the command or button>`, in plain words, no jargon.",
  ];
}

// The brief: engine off/draining notice (if any), rules in force, then each decision on its own paragraph.
export function supervisorBrief({ repo, rules = [], decisions = [], pause = null, liveRuns = 0, facts = null, fresh = [], events = [], mode = "autopilot", language = "en", submitLanguage = "en", timeZone, authorized = true, guidanceDelta = [], coreContractPathsEmpty = false, coreContractTestsEmpty = false }) {
  const notice = pauseNotice(pause, liveRuns);
  const coreNotice = coreContractsNotice(coreContractPathsEmpty, coreContractTestsEmpty, language);
  return [
    `APM decisions for ${repo}.`,
    languageRule({ submit: { language: submitLanguage }, report: { language } }),
    timeZoneRule({ report: { timeZone } }),
    ...(guidanceDelta.length ? [guidanceDelta.join("\n")] : []),
    ...(notice ? [notice] : []),
    ...(coreNotice ? [coreNotice] : []),
    rules.length ? `Rules in force:\n${rules.map(ruleLine).join("\n")}` : "No standing rules.",
    ...decisions.map(describeDecision),
    ...(events.length ? [`Supervisor events (extracted facts, not authorization; verify live state before acting). When you have handled an event, or checked that nothing is left to do, run \`apm-flow supervisor ack <id>\` with its id in brackets; the engine briefs an unacked event again:\n${events.map((line) => `- ${line}`).join("\n")}`] : []),
    ...briefWatchSections(facts, fresh),
    modeInstruction(mode, authorized, language),
  ].join("\n\n");
}

// The first prompt of a new supervisor agent: its role, the repository guidance (the config text, when set), then the brief.
export function supervisorPrompt({ repo, root, rules, decisions, pause = null, liveRuns = 0, facts = null, fresh = [], events = [], mode = "autopilot", language = "en", submitLanguage = "en", timeZone, authorized, guidance, coreContractPathsEmpty = false, coreContractTestsEmpty = false }) {
  const guide = guidanceLines({ guidance });
  return [
    `You are the APM supervisor for ${repo}, working in ${root}. Use the apm-supervisor skill.`,
    "The APM engine runs the delivery loop: it starts every worker, collects and publishes their reports, routes them and fills capacity. You start no worker and post no report. You answer the engine's decision requests with `apm-flow decide` (or recommend one with `apm-flow decide recommend`), talk with the maintainer, and record their standing instructions with `apm-flow rules add`. Run each command as its own shell call.",
    ...(guide.length ? [guide.join("\n")] : []),
    supervisorBrief({ repo, rules, decisions, pause, liveRuns, facts, fresh, events, mode, language, submitLanguage, timeZone, authorized, coreContractPathsEmpty, coreContractTestsEmpty }),
  ].join("\n\n");
}
export function permissionBrief(agentId, request, text, now) {
  return { agentId, permission: true, id: messageId(agentId, `permission:${request}`), text, createdAt: now, ids: [], events: [], attempts: 0, deliveries: [] };
}

const briefIntentOf = (lock) => lock?.briefIntent ?? null;
export const clearBriefs = (cur) => ({ ...(cur || {}), briefIntent: null, briefQueue: [] });

// The backend's refusal of a request key it already holds with a different body.
function isRequestKeyConflict(error) {
  return /agent_request_key_conflict/.test(`${error?.code ?? ""} ${error?.message ?? ""}`);
}

// An older engine stored one briefIntent. Read it once into the queue: a stored text that was not refused becomes a
// queued brief with no try yet. Anything else is dropped and its events stay due for a new brief.
function migratedQueue(lock, now) {
  const queue = briefQueueOf(lock);
  const intent = briefIntentOf(lock);
  if (!intent || queue.length) return queue;
  if (intent.text && !intent.refused && intent.agentId && intent.id) {
    return [{
      id: intent.id,
      agentId: intent.agentId,
      ids: intent.ids ?? [],
      events: intent.events ?? [],
      watch: intent.watch ?? null,
      text: intent.text,
      sessionKey: intent.sessionKey ?? null,
      createdAt: now,
      attempts: 0,
      deliveries: [],
      nextAt: null,
      lastError: null,
    }];
  }
  return queue;
}

// A quiet period: no brief, no new agent, no decision marked briefed, no delivery committed. The ledger keeps its events
// (the clock is stopped); events of a brief that failed on quota are acked, so the brief after the period is built again
// from the live view.
export function handleQuietPeriod(ctx) {
  const { engine, now, stored } = ctx;
  const queue = migratedQueue(ctx.lock, now);
  const quotaTurn = ctx.lock?.quota?.turn ?? null;
  const inFlight = quotaTurn ? (queue.find((q) => q.id === quotaTurn)?.events ?? []) : [];
  if (inFlight.length) {
    ackQuietPeriod(engine, inFlight, now);
    if (!stored((cur) => {
      const q = briefQueueOf(cur);
      if (!q.some((e) => e.id === quotaTurn)) return cur;
      const next = q.map((e) => (e.id === quotaTurn ? { ...e, events: [] } : e))
        .filter((e) => e.permission || e.ids?.length || e.events?.length || e.watch);
      return { ...cur, briefIntent: null, briefQueue: next };
    })) return { result: { waiting: null } };
    ctx.lock = readSession(engine.dir);
  } else if (briefIntentOf(ctx.lock) && !briefQueueOf(ctx.lock).length) {
    // Drop a legacy intent that carries no retry proof; its events stay due for a new brief.
    stored((cur) => (cur?.briefIntent ? { ...cur, briefIntent: null } : cur));
    ctx.lock = readSession(engine.dir);
  }
  const pendingQueue = briefQueueOf(ctx.lock);
  const waiting = ctx.open.length || ctx.watchDue || pendingQueue.length || ctx.authorizePending;
  return { result: waiting ? { waiting: ctx.lock?.agent?.agentId ?? null } : null };
}

// Migrates any legacy briefIntent into the queue and drops entries whose sessionKey no longer matches the agent.
export function cleanStaleQueue(ctx) {
  const { engine, now, stored, found } = ctx;
  if (briefIntentOf(ctx.lock)) {
    if (!stored((cur) => ({ ...cur, briefIntent: null, briefQueue: migratedQueue(cur, now) }))) {
      return { result: { waiting: found?.handle.agentId ?? null } };
    }
    ctx.lock = readSession(engine.dir);
  }
  const supersededSession = (q) => Boolean(found?.view?.sessionKey)
    && q.agentId === found.handle.agentId
    && Boolean(q.sessionKey)
    && q.sessionKey !== found.view.sessionKey;
  if (found?.view?.sessionKey && briefQueueOf(ctx.lock).some(supersededSession)) {
    if (!stored((cur) => ({ ...cur, briefQueue: briefQueueOf(cur).filter((q) => !supersededSession(q)) }))) {
      return { result: { waiting: found.handle.agentId } };
    }
    ctx.lock = readSession(engine.dir);
  }
  return null;
}

function waitingResult(ctx) {
  return { waiting: ctx.agentId, ...(ctx.deliveryErrors.length ? { deliveryErrors: ctx.deliveryErrors } : {}) };
}

function recordSuccess(ctx, entry) {
  const { engine, agentId, now, supEval, supFresh } = ctx;
  ctx.briefedIds.push(...markBriefed(engineState(engine), entry.ids ?? [], agentId, now));
  const keys = new Set(entry.events ?? []);
  const sent = supFresh.filter((x) => keys.has(x.key));
  if (supEval && sent.length) {
    const state = !sent.some((x) => x.kind === "quota") ? { ...supEval.state, pendingQuota: null } : supEval.state;
    commitSupervisorDelivery(engine, state, sent, now, entry.id);
  }
  ctx.sentEventKeys.push(...sent.map((x) => x.key));
  if (entry.watch) ctx.sentWatch = entry.watch;
  ctx.deliveredCount++;
}

function removeQueued(ctx, id) {
  return ctx.stored((cur) => {
    const q = briefQueueOf(cur);
    if (!q.some((e) => e.id === id)) return cur;
    return { ...cur, briefQueue: q.filter((e) => e.id !== id) };
  });
}

// Removes a delivered entry and persists rotation count, watch marker and lastDeliveredAt in one locked write.
// Returns false when the session lock is busy so the caller waits without recording success or double-counting.
function completeQueued(ctx, entry) {
  const at = new Date(ctx.now).toISOString();
  return ctx.stored((cur) => {
    const q = briefQueueOf(cur);
    if (!q.some((e) => e.id === entry.id)) return cur;
    // The brief reached the agent: it now holds the guidance the entry carried (a removal drops the record).
    let counted = {};
    if (cur?.agent?.agentId === ctx.agentId) {
      const { guidance: held, ...rest } = cur.agent;
      const guidance = entry.guidance ? entry.guidance.hash : held;
      counted = { agent: { ...rest, ...(guidance ? { guidance } : {}), briefs: (cur.agent.briefs ?? 0) + 1 } };
    }
    return {
      ...cur,
      briefQueue: q.filter((e) => e.id !== entry.id),
      ...counted,
      ...(entry.watch ? { watch: entry.watch } : {}),
      lastDeliveredAt: at,
    };
  });
}

// Records a failed try on its own brief. Returns false when the session lock is busy: nothing is recorded, so the
// caller waits and the next tick retries the same try with the backoff unchanged.
function failQueued(ctx, entry, error) {
  const { engine, now, stored } = ctx;
  const message = firstLine(error);
  const attempts = (entry.attempts ?? 0) + 1;
  const at = new Date(now).toISOString();
  if (attempts >= BRIEF_RETRY_MAX) {
    // Remove from the queue ahead of the side effects: on a busy lock the next tick retries the removal, so one
    // brief yields one dead letter.
    if (!removeQueued(ctx, entry.id)) return false;
    engineState(engine).deadLetters.append({
      id: entry.id,
      kind: "brief",
      subject: { agentId: entry.agentId, decisions: entry.ids ?? [], events: entry.events ?? [] },
      deliveries: [...(entry.deliveries ?? []), at],
      deadAt: at,
      lastError: message,
    });
    engineState(engine).events.append({ kind: "supervisor.brief-dead-letter", id: entry.id, agentId: entry.agentId }, now);
    markBriefEventsDead(engine, entry.events ?? [], now);
    ctx.briefedIds.push(...markBriefed(engineState(engine), entry.ids ?? [], entry.agentId, now));
    return true;
  }
  const nextAt = new Date(now + BRIEF_RETRY_BASE_MS * 2 ** (attempts - 1)).toISOString();
  if (!stored((cur) => {
    const q = briefQueueOf(cur);
    if (!q.some((e) => e.id === entry.id)) return cur;
    return { ...cur, briefQueue: q.map((e) => (e.id === entry.id ? { ...e, attempts, deliveries: [...(e.deliveries ?? []), at], lastError: message, nextAt } : e)) };
  })) return false;
  ctx.deliveryErrors.push({ id: entry.id, error: message, attempts, max: BRIEF_RETRY_MAX, nextAt });
  return true;
}

// Delivers one brief entry (queued retry or new brief) and handles its outcome:
// key conflict -> remove and record success; quota rejection -> record, ack, remove, wait; other -> failQueued.
// Returns { result } when the caller must stop and wait, or null to continue.
async function sendEntry(ctx, entry, retry) {
  const { engine, backend, found, now, currentProvider, agentId, stored } = ctx;
  try {
    await deliverMessage(backend, found.handle, entry.text, entry.id, retry);
  } catch (error) {
    if (isRequestKeyConflict(error)) {
      if (!completeQueued(ctx, entry)) return { result: waitingResult(ctx) };
      engineState(engine).events.append({ kind: "supervisor.brief-key-conflict", agentId, id: entry.id }, now);
      recordSuccess(ctx, entry);
      return null;
    }
    const rejected = currentProvider && quotaRejection(currentProvider, error, now, now, ctx.quota?.failures);
    if (rejected) {
      recordQuotaRejection(engine.dir, rejected, now);
      const nextQuota = { ...rejected, turn: entry.id, agentId, observedAt: new Date(now).toISOString() };
      ctx.quota = nextQuota;
      ackQuietPeriod(engine, entry.events ?? [], now);
      if (!entry.permission) removeQueued(ctx, entry.id);
      stored((cur) => ({ ...cur, quota: nextQuota }));
      return { result: waitingResult(ctx) };
    }
    if (!failQueued(ctx, entry, error)) return { result: waitingResult(ctx) };
    return null;
  }
  if (!completeQueued(ctx, entry)) return { result: waitingResult(ctx) };
  recordSuccess(ctx, entry);
  return null;
}

export async function drainDueQueueStep(ctx) {
  ctx.agentId = ctx.found.handle.agentId;
  for (const entry of ctx.dueQueue) {
    // A retry sends the text of the first attempt: the same key then always names the same request.
    const wait = await sendEntry(ctx, entry, true);
    if (wait) return wait;
  }
  return null;
}

// The guidance hash the agent holds: that of its last queued brief that carries one (not sent yet), else its record.
function heldGuidance(lock, agentId) {
  const queued = briefQueueOf(lock).filter((q) => q.agentId === agentId && q.guidance).at(-1)?.guidance;
  if (queued) return queued.hash;
  return lock?.agent?.agentId === agentId ? lock.agent.guidance : null;
}

function buildNewBriefEntry(ctx, newIds, newEvents) {
  const { engine, found, now, supEval, rules, pending, pause, liveRuns, facts, fresh, supMode, authorizePending, watchForNew, agentId } = ctx;
  const newEventLines = supEval ? formatEventLines(newEvents, supEval.state.ledger) : [];
  const evDigest = newEvents.length ? `:${newEvents.map((x) => x.key).sort().join(",")}` : "";
  const guidanceDelta = guidanceDeltaLines(heldGuidance(ctx.lock, agentId), engine.config);
  const text = ctx.buildBrief({
    repo: engine.repo,
    rules,
    decisions: pending,
    pause,
    liveRuns,
    facts,
    fresh,
    events: newEventLines,
    mode: supMode,
    language: engine.config.report?.language ?? "en",
    timeZone: engine.config.report?.timeZone,
    submitLanguage: engine.config.submit?.language ?? "en",
    authorized: supMode !== "autopilot" || authorizePending || isAuthorizedAgent(engine.dir, agentId),
    coreContractPathsEmpty: !hasCoreContractGlobs(engine.config.coreContracts?.paths),
    coreContractTestsEmpty: !hasCoreContractGlobs(engine.config.coreContracts?.tests),
    ...(guidanceDelta.length ? { guidanceDelta } : {}),
  });
  return {
    agentId,
    ids: newIds,
    events: newEvents.map((x) => x.key),
    watch: watchForNew,
    id: messageId(agentId, `brief:${new Date(now).toISOString()}:${ctx.quota?.turn ?? "initial"}:${newIds.join(",")}:${watchForNew?.digest ?? ""}${evDigest}`),
    text,
    ...(guidanceDelta.length ? { guidance: { hash: guidanceHash(engine.config) } } : {}),
    sessionKey: found.view.sessionKey ?? null,
    createdAt: now,
    attempts: 0,
    deliveries: [],
    nextAt: null,
    lastError: null,
  };
}

function finishExistingBrief(ctx) {
  const { engine, agentId, briefedIds, sentEventKeys, sentWatch, deliveredCount, deliveryErrors } = ctx;
  if (!briefedIds.length && !sentEventKeys.length && !sentWatch && !deliveredCount && !deliveryErrors.length) {
    const remaining = briefQueueOf(readSession(engine.dir)).filter((q) => q.agentId === agentId);
    return remaining.length ? { waiting: agentId } : null;
  }
  return {
    agentId,
    briefed: briefedIds,
    created: false,
    ...(sentWatch ? { watch: sentWatch.digest } : {}),
    ...(sentEventKeys.length ? { events: sentEventKeys } : {}),
    ...(deliveryErrors.length ? { deliveryErrors } : {}),
  };
}

export async function sendNewBriefStep(ctx) {
  const { backend, found, stored, pending, watchForNew, freshForNew, authorizePending } = ctx;
  const newIds = pending.map((d) => d.id);
  const newEvents = freshForNew;
  if (newIds.length || watchForNew || newEvents.length || authorizePending) {
    if (!await readyToSend(backend, found.handle, found.view)) return waitingResult(ctx);
    const entry = buildNewBriefEntry(ctx, newIds, newEvents);
    if (!stored((cur) => ({ ...cur, briefQueue: [...briefQueueOf(cur), entry] }))) return waitingResult(ctx);
    const wait = await sendEntry(ctx, entry, false);
    if (wait) return wait.result;
  }
  return finishExistingBrief(ctx);
}

async function forkPriorContext(backend, prior) {
  // A gone supervisor's conversation goes to its replacement where the backend can fork it. A rotated one's does not:
  // the rotation exists to start with an empty conversation.
  if (!prior?.agentId || prior.rotated || prior.kind !== backend.kind || typeof backend.forkContext !== "function") return undefined;
  try {
    const attachment = await backend.forkContext(prior);
    return attachment ? [attachment] : undefined;
  } catch (e) {
    ignore("the previous supervisor's context cannot be forked: start without an attachment", e);
    return undefined;
  }
}

function makeSupervisorPreConfine(engine, choice, now) {
  // The supervisor runs in the repo root, so it is confined like any other agent: the backend invokes preConfine
  // with the root before the agent starts, so its first turn already carries the supervisor's deny list.
  return (targetDir) => {
    if (!targetDir) return null;
    const confined = confineWorktree(engine.config, { role: "supervisor", provider: parseTarget(choice.provider).provider }, targetDir);
    if (confined?.problems?.length) throw new Error(`supervisor worktree confinement failed: ${confined.problems.join("; ")}`);
    if (confined) engineState(engine).events.append({ kind: "supervisor.confine", file: confined.file, problems: confined.problems }, now);
    return confined?.launch ?? null;
  };
}

function recordHandoff(engine, prior, { previous, agentId, choice, hasContext, now }) {
  if (previous === "none") return null;
  const fromProvider = prior.provider ?? null;
  const handoff = { from: previous, fromProvider, toProvider: choice.provider, hasContext };
  engineState(engine).events.append({
    kind: "supervisor.handoff",
    fromAgentId: previous,
    toAgentId: agentId,
    fromProvider,
    toProvider: choice.provider,
    hasContext,
    reason: prior.rotated ? "rotated" : "original gone",
  }, now);
  return handoff;
}

function finishCreatedBrief(ctx, { agentId, handoff }) {
  const { engine, pending, supEval, supFresh, watchMark, stored, now } = ctx;
  const briefed = markBriefed(engineState(engine), pending.map((d) => d.id), agentId, now);
  if (supEval && supFresh.length) {
    const state = !supFresh.some((x) => x.kind === "quota") ? { ...supEval.state, pendingQuota: null } : supEval.state;
    commitSupervisorDelivery(engine, state, supFresh, now, null);
  }
  if (watchMark && !stored((cur) => ({ ...cur, watch: watchMark }))) return { waiting: agentId };
  return {
    agentId,
    briefed,
    created: true,
    ...(watchMark ? { watch: watchMark.digest } : {}),
    ...(supFresh.length ? { events: supFresh.map((x) => x.key) } : {}),
    ...(handoff ? { handoff } : {}),
  };
}

// Records a new engine agent in the session. The claim of the agent it replaces goes with it, so the successor starts with no
// --force. A claim of another session (a maintainer chat, a forced takeover) stays: dropClaimOf checks the owner under the
// claim mutex. Returns false when the lock is busy.
function recordSuccessor(ctx, { agentId, prior }) {
  const { engine, backend, choice, now, stored, rotatedFrom, continuedFrom } = ctx;
  const outgoing = rotatedFrom ?? continuedFrom ?? prior?.agentId;
  let released = null;
  const ok = stored((cur) => {
    const base = dropClaimOf(clearBriefs(cur), outgoing);
    released = base.id !== cur?.id ? cur.id : null;
    return {
      ...base,
      quota: null,
      previousAgent: null,
      lastDeliveredAt: new Date(now).toISOString(),
      agent: { kind: backend.kind, agentId, provider: choice.provider, ...(choice.why ? { providerReason: choice.why } : {}), at: new Date(now).toISOString(), briefs: 1, version: VERSION, ...(guidanceHash(engine.config) ? { guidance: guidanceHash(engine.config) } : {}) },
    };
  });
  if (ok && released) engineState(engine).events.append({ kind: "supervisor.claim-released", id: released, agentId: outgoing, reason: rotatedFrom ? "rotation" : "continuation" }, now);
  return ok;
}

export async function createSupervisorStep(ctx) {
  const { engine, backend, now, stored, choice, rules, pending, pause, liveRuns, facts, fresh, supEventLines, supMode, authorizePending, rotatedFrom, continuedFrom } = ctx;
  // No supervisor agent: the engine starts one (no approval; docs/architecture-v3 section 10), once the lock that
  // records it is free, so a busy lock never leads to a second agent.
  if (!stored((cur) => ({ ...(cur || {}) }))) return { waiting: null };
  const prior = ctx.priorAgentOf(ctx);
  const previous = prior?.agentId ?? "none";
  const attachments = await forkPriorContext(backend, prior);
  const handle = await backend.create({
    run: null,
    title: `Supervisor · ${engine.repo}`,
    workspaceTitle: SUPERVISOR_WORKSPACE_TITLE,
    cwd: engine.config.root,
    worktree: null,
    worktreeKey: SUPERVISOR_KEY,
    primaryProject: true,
    prompt: ctx.buildPrompt({ repo: engine.repo, root: engine.config.root, rules, decisions: pending, pause, liveRuns, facts, fresh, events: supEventLines, mode: supMode, timeZone: engine.config.report?.timeZone, language: engine.config.report?.language ?? "en", submitLanguage: engine.config.submit?.language ?? "en", guidance: engine.config.guidance, coreContractPathsEmpty: !hasCoreContractGlobs(engine.config.coreContracts?.paths), coreContractTestsEmpty: !hasCoreContractGlobs(engine.config.coreContracts?.tests) }),
    ...(attachments ? { attachments } : {}),
    outputSchema: null,
    provider: choice.paseo.provider,
    model: choice.paseo.model,
    thinking: choice.paseo.thinking,
    mode: choice.mode,
    labels: ctx.labels(engine.repo),
    metadata: { "apm.role": "supervisor", "apm.repo": engine.repo },
    idempotencyKey: `apm-supervisor:${engine.repo}:after:${previous}`,
    preConfine: makeSupervisorPreConfine(engine, choice, now),
  });
  const agentId = handle.agentId;
  // Recorded before the session write, which a busy lock can refuse: the next tick only finds this agent by its label.
  // The rights of a rotated agent move first for the same reason, so that tick finds the replacement already bound.
  engineState(engine).events.append({ kind: "supervisor.created", agentId, provider: choice.provider, ...(choice.why ? { why: choice.why } : {}) }, now);
  if (!authorizePending && (rotatedFrom || continuedFrom)) {
    transferAuthorizedAgent(engine.dir, rotatedFrom ?? continuedFrom, agentId, { now, reason: rotatedFrom ? "rotation" : "continuation" });
  }
  if (!recordSuccessor(ctx, { agentId, prior })) return { waiting: null };
  if (authorizePending) bindAuthorizedAgent(engine.dir, agentId, { now });
  const handoff = recordHandoff(engine, prior, { previous, agentId, choice, hasContext: Boolean(attachments), now });
  return finishCreatedBrief(ctx, { agentId, handoff });
}
