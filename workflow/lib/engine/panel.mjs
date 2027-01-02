// The board's APM status panel reads one repository through `apm-flow engine panel --json` (see docs/design.md section 9):
// engine health, the supervisor claim, cached preflight failures, the active profile, runtime entries,
// what waits on the maintainer (decisions, pending permission requests, PRs without a verdict, PRs to approve), runs,
// recent relayed instructions (relays), capacity and providers (with the usage Paseo reported, usage.json, and the quota gate admission applies). Files only:
// no GitHub call, no Paseo connection, so the board can ask often.
import { shortSha } from "../../../shared/helpers.mjs";
import { labelNames } from "../../../shared/queue-order.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { activeSession, isEngineAgent, readSession } from "../supervisor-session.mjs";
import { pausedWork } from "../config/runtime.mjs";
import { VERDICT_LABELS, issueFromBranch } from "../protocol.mjs";
import { BLOCKED_STATE, DESIGN_STATE, placePrReview, REVIEW_STATE, WORKING_STATE } from "../../../shared/review-placement.mjs";
import { allParticipatingTargets, parseTarget } from "../providers.mjs";
import { capacityFor, runtimeGates } from "./admit.mjs";
import { cannotTakeWork, configWarningsOf, handoffTargets, NO_BROWSER, pausedHandoffTargets } from "./control.mjs";

// The config warnings (a renamed key) as one preflight warn entry, read live from the config the panel was built with,
// so they show before the first doctor run too. A cached doctor result with the same id already shows them.
// The warnings the last tick recorded in health include an old state label on a live item (control.mjs).
const configWarnEntry = (config, cachedFailed, health = null) => {
  const warnings = [...new Set([...configWarningsOf(config), ...(health?.configWarnings ?? [])])];
  if (!warnings.length || cachedFailed.some((x) => x.id === "config.warn")) return [];
  return [{ id: "config.warn", level: "warn", detail: warnings.join("; "), fix: warnings.some((w) => /apm-flow migrate/.test(w)) ? "run apm-flow migrate" : null, command: null }];
};
import { allDecisions, openDecisions, showDecisions } from "./decisions.mjs";
import { supervisorModeOf, readMode } from "../supervisor-mode.mjs";
import { supervisorAvailability, supervisorCandidates } from "./supervisor-agent.mjs";
import { buildSupervisorInbox } from "./supervisor-status.mjs";
import { approvalOf, readMerges } from "./merge.mjs";
import { queueView, queueViewOf, readMergeQueue } from "./merge-queue.mjs";
import { filesState } from "./state/index.mjs";
import { readStalls } from "./stalls.mjs";
import { readNarrative, readOutbox, readWatch, reportRates } from "./watch.mjs";
import { pendingReviewJobs } from "./delivery.mjs";
import { recoveryProviderStatus } from "./recovery.mjs";
import { activeByRole, holdsSlot, isActive, listRuns, ownsTarget } from "./runs.mjs";
import { listBindings, refusalOf, refusedEntries } from "./implementers.mjs";
import { pendingAsks } from "./permissions.mjs";
import { filingAsk, heldFilings } from "./filings.mjs";
import { usageProviderId } from "./models.mjs";
import { pendingSignals } from "./signals.mjs";
import { ciState, LOCAL_DAY_MS, readSnapshot } from "./snapshot.mjs";
import { verifiedFor } from "../verdict.mjs";
import { stateOf } from "./state/index.mjs";
import { listFollowUps } from "./follow-ups.mjs";
import { queuedRefusal, verifierRefusalText } from "./store.mjs";
import { readReview, reviewHold } from "./reviews.mjs";
import { engineAlerts, engineStale, readHealth, readQueue } from "./tick.mjs";
import { engineVersionCheck, stateWarningCheck } from "../preflight.mjs";
import { nonBlockingState } from "./non-blocking.mjs";
import { hostFseventsd, hostThrottle } from "./host-load.mjs";
import { attentionRuns, normalizeQueued, recentPromotions } from "./cli.mjs";
import { recentRelays } from "./relay.mjs";
import { CARD_FACTS_MAX_AGE_MS, CARD_FACTS_VERSION } from "../../../shared/card-facts.mjs";
import { snapshotReadMaxAgeMs } from "../../../shared/snapshot-age.mjs";
import { poolOfWindow, quotaCheck, quotaSettingsFor, quotaThresholdsFor, readUsage, readUsageHistory, usageFor, windowLimit } from "./quota.mjs";

// Runs that ended longer ago than this are left out unless they still need someone ("All · 24 h" on the board).
export const RECENT_MS = 24 * 3600_000;
// The panel carries the live and attention runs plus this many other runs of the window, newest first; the board's
// "Show more" reads the rest with `engine runs --rows`.
export const PANEL_RUNS = 50;
// Expired runtime entries stay this long, struck through, then drop.
export const EXPIRED_SHOWN_MS = 10 * 60_000;
// The roles the Capacity line always shows; others only while one runs.
const CAPACITY_ROLES = ["implementer", "verifier", "reviewer"];

// The title of the issue or PR a run works on (from the snapshot; null without one). An implementer works on the issue,
// other roles on the PR.
const runTitle = (snap, r) => {
  const issue = snap?.issues?.find((i) => i.number === r.ref?.issue)?.title;
  const pr = snap?.prs?.find((p) => p.number === r.ref?.pr)?.title;
  return (r.role === "implementer" ? issue || pr : pr || issue) || null;
};

// A run waiting for quota lists where the maintainer could hand it off (the run sheet's Hand off).
// title: the work's title from the snapshot. slot: true when the run holds a role capacity slot (the same predicate as the capacity count).
export const slimRun = (r, engine, snap = null) => ({
  run: r.run, role: r.role, phase: r.phase, ref: r.ref, state: r.state, attempt: r.attempt ?? 1, provider: r.provider, model: r.model,
  title: runTitle(snap, r), slot: holdsSlot(r),
  startedBy: r.startedBy ?? null, times: r.times, note: r.note ?? null, agentId: r.backend?.agentId ?? null,
  targetHead: r.targetHead ?? null,
  reconciliation: r.reconciliation ?? null,
  result: r.result ? { status: r.result.status ?? null, summary: r.result.summary ?? null } : null,
  delivery: r.delivery ? { source: r.delivery.source ?? null, checked: r.delivery.checked ?? null, lastError: r.delivery.lastError ?? null, publishError: r.delivery.publishError ?? r.delivery.published?.stateError ?? null, evidence: r.delivery.evidence ?? null } : null,
  denials: r.denials?.length ? r.denials : null,
  routed: r.routed ?? null,
  bypass: r.bypass ?? null,
  queueReason: r.queueReason ?? null,
  userWaitSuspended: r.userWaitSuspended ?? null,
  // Work that needs a browser is not offered a target that cannot run one: the board's button would move it there.
  handoff: r.state === "suspended" && engine ? handoffTargets(engine, r, engine.now()).filter((t) => t.detail !== NO_BROWSER) : null,
});

// Formats a reset timestamp (epoch ms or ISO string) as an ISO string, or null.
function isoReset(v) {
  if (typeof v === "number" && Number.isFinite(v)) return new Date(v).toISOString();
  if (typeof v === "string" && v) return v;
  return null;
}

function verdictOf(p, labels, config) {
  if (p.complete !== false) return verifiedFor(p.comments || [], p.headRefOid, config) ?? "none";
  if (labels.includes(VERDICT_LABELS.pass)) return "pass";
  if (labels.includes(VERDICT_LABELS.fail)) return "fail";
  return "none";
}

function preflightOf(preflight, cachedFailed, liveFailed, now) {
  if (preflight) return { at: preflight.at ?? null, failed: [...cachedFailed, ...liveFailed] };
  if (liveFailed.length) return { at: new Date(now).toISOString(), failed: liveFailed };
  return null;
}

// Queued entries for the panel: queue.json jobs plus refused bound-implementer entries. A refused bound implementer
// whose pinned provider cannot take work (and is not held by a dispatch-wide pause or an owning run) carries its
// provider, reset time, and eligible handoff targets so the board's Task brief can offer Hand off before any card opens.
function queuedForPanel({ config, dir, state, store = null, runs, bindings, now }) {
  const jobs = normalizeQueued(readQueue(dir));
  const refused = refusedEntries(bindings);
  if (!refused.length) return jobs;
  const gates = runtimeGates(store ?? null);
  const engine = { config, dir, state, store, now: () => now };
  const status = gates.paused.all ? null : recoveryProviderStatus(engine, now);
  const byIssue = new Map(bindings.map((b) => [b.issue, b]));
  const owningIssues = new Set(runs.filter((r) => r.role === "implementer" && r.ref?.issue != null && ownsTarget(r)).map((r) => r.ref.issue));
  const enriched = refused.map((entry) => {
    if (gates.paused.all || entry.issue == null || owningIssues.has(entry.issue)) return entry;
    const b = byIssue.get(entry.issue);
    if (!b || b.split || !b.provider || !refusalOf(b)) return entry;
    const reasons = cannotTakeWork(engine, gates, status, b.provider);
    if (!reasons.length) return entry;
    const q = status(b.provider, { startWork: false });
    const rawReset = q && !q.available ? q.resetsAt : null;
    const factReset = b.refusal?.reasonFacts?.find((f) => f && typeof f === "object" && "resetsAt" in f && f.resetsAt)?.resetsAt ?? null;
    const resetsAt = isoReset(rawReset ?? factReset);
    const handoff = pausedHandoffTargets(engine, { role: "implementer", provider: b.provider, ref: { issue: b.issue } }, gates, now)
      .filter((t) => t.detail !== NO_BROWSER);
    return { ...entry, provider: b.provider, resetsAt, handoff };
  });
  return [...jobs, ...enriched];
}

// The runs of the "All · 24 h" window, newest admitted first: live ones, ones that need attention, and those updated
// within RECENT_MS. The first two kinds are pinned: the panel never leaves them out.
export const newestFirst = (a, b) => String(b.times?.admitted).localeCompare(String(a.times?.admitted)) || b.run.localeCompare(a.run);
export const isPinned = (r) => ownsTarget(r) || attentionRuns([r]).length > 0;
export const inWindow = (r, now) => isPinned(r) || now - Date.parse(r.times?.updated || r.times?.admitted) < RECENT_MS;

// A hold's work title: the snapshot's issue or PR with that number (`apm-flow hold <n>` stores a PR number as `issue`).
const holdTitle = (snap, e) => {
  const n = e.pr ?? e.issue;
  return (snap?.issues?.find((i) => i.number === n)?.title || snap?.prs?.find((p) => p.number === n)?.title) || null;
};

// Why the engine refused the last answer of an open decision (it reopened the card), or null.
const refusedReason = (d) => (d.rejections?.at(-1) ?? d.voided ?? null)?.reason || null;
// The question of an open decision, with that reason as its last line.
const refusedNote = (d) => {
  const reason = refusedReason(d);
  return reason ? `${d.question}\nLast answer refused: ${reason}` : d.question;
};

function runtimeEntries(store, now, snap = null) {
  if (!store) return { entries: [], error: null };
  try {
    const all = store.runtime({ includeExpired: true });
    const entries = all
      .map((e) => ({ ...e, ...(e.kind === "hold" ? { title: holdTitle(snap, e) } : {}), expired: typeof e.until === "string" && Date.parse(e.until) <= now }))
      .filter((e) => !e.expired || now - Date.parse(e.until) < EXPIRED_SHOWN_MS);
    return { entries, error: null };
  } catch (e) {
    return { entries: [], error: e.message };
  }
}

// The quota gate admission applies (usageProviderStatus) over a provider's targets: available when any target is;
// else the blocked target that resets first. null when no participating target names the provider.
function gate(config, usage, targets, now, recoveryStatus) {
  if (!targets.length) return null;
  const st = targets.map((t) => {
    const recovery = recoveryStatus(t);
    if (recovery.hard) return { ...recovery, pausePercent: null };
    const s = quotaSettingsFor(config, t);
    if (!s.enabled) return { available: true, detail: "guard off", pausePercent: null, resetsAt: null };
    const c = quotaCheck(config, usage, t, s.pausePercent, { now, weeklyPct: s.weeklyAskPercent });
    return { available: !c.over, detail: c.detail, pausePercent: s.pausePercent, resetsAt: c.resetsAt };
  });
  const open = st.find((s) => s.available);
  const blocked = st.filter((s) => !s.available).sort((a, b) => (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity))[0];
  const s = open ?? blocked;
  const probed = !open && s.kind === "probe";
  const probe = probed ? { probe: s.probe } : {};
  const kind = probed ? "probe" : "threshold";
  return { available: Boolean(open), kind: open ? null : kind, detail: s.detail ?? null, pausePercent: s.pausePercent ?? null, resetsAt: s.resetsAt ? new Date(s.resetsAt).toISOString() : null, ...probe };
}

// The quiet block of the supervisor for the panel. When every supervisor candidate is held by a recovery probe only,
// it adds `cause: "probe"` and the first candidate's probe fact. Other quiet blocks keep their shape.
function quietBlock(quiet, config, dir, now) {
  const block = { until: quiet.until ?? null, reason: quiet.reason, provider: quiet.provider ?? null };
  if (quiet.reason !== "exhausted") return block;
  const status = recoveryProviderStatus({ config, dir }, now);
  const held = supervisorCandidates(config).map((t) => status(t, { startWork: false }));
  return held.length && held.every((s) => s?.kind === "probe") ? { ...block, cause: "probe", probe: held[0].probe } : block;
}

// The windows the quota gate refuses: for each participating target with the guard on, the windows that target sees
// (usageFor) that quotaCheck's rule marks over (a weekly window at weeklyAskPercent, any other at pausePercent).
function blockedWindows(config, usage, targets, now) {
  const blocked = new Set();
  for (const t of targets) {
    const s = quotaSettingsFor(config, t);
    if (!s.enabled) continue;
    for (const w of usageFor(config, usage, t, now)?.windows ?? []) if (w.usedPct >= windowLimit(config, t, w, s.pausePercent, s.weeklyAskPercent)) blocked.add(w);
  }
  return blocked;
}

// One usage window for the board: its agy pool (null when none applies) and whether the quota gate refuses it.
const windowBlock = (config, name, w, blocked) =>
  ({ id: w.id ?? null, name: w.label ?? w.id, usedPercent: w.usedPct, resetsAt: w.resetsAt ?? null, pool: poolOfWindow(config, name, w), blocked: blocked.has(w) });

function providers(config, dir, runs, pauses, now) {
  const usage = readUsage(dir);
  const history = readUsageHistory(dir).providers;
  const targets = allParticipatingTargets(config);
  const recoveryStatus = recoveryProviderStatus({ config, dir }, now);
  const allowed = [...new Set(targets.map((t) => parseTarget(t).provider))];
  const live = runs.filter(isActive);
  const names = [...new Set([...allowed, ...live.map((r) => parseTarget(r.provider || "").provider).filter(Boolean)])];
  return names.map((name) => {
    const u = usageFor(config, usage, name, now);
    const mine = targets.filter((t) => parseTarget(t).provider === name);
    const status = gate(config, usage, mine, now, recoveryStatus);
    const blocked = blockedWindows(config, usage, mine, now);
    const withHistory = (w) => ({
      ...windowBlock(config, name, w, blocked),
      history: history[usageProviderId(name)]?.windows?.[w.id] ?? [],
    });
    const poolUsage = mine.filter((target) => parseTarget(target).pool)
      .map((target) => [target, usageFor(config, usage, target, now)]);
    const report = u ?? poolUsage.find(([, report]) => report)?.[1];
    const poolWindows = Object.fromEntries(poolUsage.map(([target, report]) =>
      [target, (report?.windows ?? []).map(withHistory)]));
    const pause = pauses.find((e) => e.provider === name) ?? (status?.available ? null : pauses.find((e) => e.provider && parseTarget(e.provider).provider === name) ?? null);
    return {
      name,
      allowed: allowed.includes(name),
      targets: mine,
      running: live.filter((r) => parseTarget(r.provider || "").provider === name).map((r) => ({ run: r.run, role: r.role, ref: r.ref, provider: r.provider ?? null })),
      pause,
      quota: report ? {
        error: report.error ? String(report.error) : null,
        ...(report.plan ? { plan: report.plan } : {}),
        windows: (u?.windows ?? []).map(withHistory),
        ...(poolUsage.length ? { poolWindows } : {}),
      } : null,
      status,
      // The board's provider card thresholds: one entry for the base provider and one for each participating target.
      thresholds: Object.fromEntries([...new Set([name, ...mine])].map((t) => [t, quotaThresholdsFor(config, t)])),
    };
  });
}

// Permission requests nobody answered yet: those of the active runs, the engine's supervisor
// (supervisor-session.json permissions.asks), and bound unarchived implementer sessions without a live run (deduplicated by
// (agentId, request) and (run, request)). The panel and `apm-flow engine asks` read the same list.
// The held filings (filings.mjs) are listed too, in the same shape, whether or not their run is still live.
export function pendingPermissions(runs, lock, bindings = [], filings = []) {
  const asks = pendingAsks(runs.filter(isActive), bindings, { byRun: true });
  const noAsk = (at) => ({ subject: null, rule: null, pattern: null, at });
  const permissions = asks.filter((p) => p.r).map(({ r, request, ask }) => ({ run: r.run, request, role: r.role, provider: r.provider, model: r.model, ref: r.ref, cwd: r.cwd ?? null, agentId: r.backend?.agentId ?? null, ...(ask ?? noAsk(r.times?.updated ?? null)) }));
  const supervisorAsks = Object.entries(lock?.permissions?.asks || {}).filter(([id]) => lock.permissions.seen?.[id] === "pending");
  for (const [request, ask] of supervisorAsks) permissions.push({ run: "supervisor", request, role: "supervisor", provider: lock.agent?.provider ?? null, model: null, ref: null, agentId: lock.permissions.agentId ?? null, ...ask });
  for (const { b, run, request, ask } of asks.filter((p) => p.b)) {
    permissions.push({
      run, request, role: "implementer",
      provider: b.provider ?? b.agent?.provider ?? null,
      model: b.model ?? b.agent?.model ?? null,
      ref: { issue: b.issue, pr: b.pr ?? null },
      cwd: b.worktree ?? null,
      agentId: b.agent.agentId,
      ...(ask ?? noAsk(b.orphanLive?.at ?? null)),
    });
  }
  for (const [request, card] of Object.entries(lock?.asyncCards ?? {})) {
    if (!card.answer && !card.retired) permissions.push({ run: "supervisor", request, role: "supervisor", model: null, ref: null, agentId: card.agentId, ...card.ask });
  }
  for (const f of filings) permissions.push(filingAsk(f));
  // Every row names `held` and `heldWhy` (null when absent): the supervisor reads them before it answers.
  return permissions.map((p) => ({ ...p, held: p.held ?? null, heldWhy: p.heldWhy ?? null }));
}

// The chat that holds the fresh claim, and whether autopilot is bound to it: the board offers "Bind this chat" while not bound.
const claimField = (dir, online) => {
  const agentId = online?.paseoAgentId ?? null;
  if (!agentId || isEngineAgent(online, agentId)) return {};
  const rec = readMode(dir);
  return { claim: { agentId, bound: rec?.mode === "autopilot" && rec.authorizedAgentId === agentId } };
};

// A supervisor with briefs that wait too long gets a stale marker for the board banner.
export const SUPERVISOR_STALE_MS = 30 * 60_000;

const briefTimeOf = (entry) => {
  const created = entry?.createdAt;
  if (typeof created === "number" && Number.isFinite(created)) return created;
  if (typeof created === "string") {
    const parsed = Date.parse(created);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

export function supervisorStale({ lock, supMode, quiet, now = Date.now() }) {
  if (supMode === "idle") return null;
  if (quiet) return null;
  const queue = Array.isArray(lock?.briefQueue) ? lock.briefQueue : [];
  if (!queue.length) return null;
  const times = queue.map(briefTimeOf).filter((t) => t != null);
  if (!times.length) return null;
  const oldest = Math.min(...times);
  if (now - oldest <= SUPERVISOR_STALE_MS) return null;
  const stored = lock?.lastDeliveredAt ?? null;
  let delivered = NaN;
  if (typeof stored === "number") delivered = stored;
  else if (typeof stored === "string") delivered = Date.parse(stored);
  if (stored != null && Number.isFinite(delivered) && now - delivered <= SUPERVISOR_STALE_MS) return null;
  return { pending: queue.length, oldestAt: new Date(oldest).toISOString(), lastDeliveredAt: Number.isFinite(delivered) ? new Date(delivered).toISOString() : null };
}

function decisionContext(d) {
  const context = { role: d.context?.role ?? null };
  for (const key of ["shape", "pattern", "count", "rule"]) {
    if (d.context?.[key] !== undefined) context[key] = d.context[key];
  }
  if (d.kind === "follow-up-missing" && d.context?.followUp) context.followUp = d.context.followUp;
  return context;
}

// The panel's read model. config: the effective config; dir: the state directory; store: the ConfigStore.
export function panelState({ config, dir, state = filesState(dir), store = null, now = Date.now() }) {
  const health = readHealth(dir);
  const lock = readSession(dir);
  const online = activeSession(dir, now);
  const preflight = stateOf(dir).doc("preflight").get();
  const snap = readSnapshot(dir);
  const runtime = runtimeEntries(store, now, snap);
  const live = runtime.entries.filter((e) => !e.expired);
  // The index (live and unrouted runs) and the last day folders; older finished runs are not read.
  const runs = listRuns(stateOf(dir), { since: now - 24 * 3600_000 });
  const queued = readQueue(dir);

  const supMode = supervisorModeOf(config, dir);
  const authorizePending = supMode === "autopilot" && Boolean(readMode(dir)?.authorizePending);
  const needsAuthorization = supMode === "autopilot" && !authorizePending && !readMode(dir)?.authorizedAgentId;
  const hasSupervisorAgent = Boolean(online || lock?.agent?.agentId);
  const supWaiting = !hasSupervisorAgent && supMode !== "idle"
    && !supervisorCandidates(config).some((t) => supervisorAvailability({ config, store, dir, now: () => now }, now)(t))
    ? "quota"
    : null;
  const previousAgentId = lock?.previousAgent?.agentId ?? null;
  // The supervisor's quiet period (engine/supervisor-agent.mjs supervisorQuiet), kept in supervisor.json.
  const supervisorDoc = state.doc("supervisor").get();
  const quiet = supMode === "idle" ? null : supervisorDoc?.quiet ?? null;
  // The log keeps every dead letter. The panel counts only those whose ledger entry is still dead and unacked: a record
  // the ledger no longer holds (retired event), or one the supervisor acked, is history.
  const supervisorDeadLetters = new Set(state.deadLetters.list().map((d) => d.id).filter((id) => {
    const item = supervisorDoc?.ledger?.[id];
    return item?.dead && !item.acked;
  })).size;
  const decisionTitle = (d) => {
    if (d.title) return d.title;
    if (d.ref?.issue) {
      const issue = snap?.issues?.find((i) => i.number === d.ref.issue);
      if (issue?.title) return issue.title;
    }
    if (d.ref?.pr) {
      const pr = snap?.prs?.find((p) => p.number === d.ref.pr);
      if (pr?.title) return pr.title;
    }
    return null;
  };
  const decisions = showDecisions(openDecisions(stateOf(dir)), supMode).map((d) => ({
    id: d.id, kind: d.kind, ...(d.key ? { key: d.key } : {}), ...(d.target ? { target: d.target } : {}), title: decisionTitle(d), ...(d.titleMsg ? { titleMsg: d.titleMsg } : {}), question: refusedNote(d), ...(d.questionMsg ? { questionMsg: d.questionMsg } : {}), refused: refusedReason(d), facts: d.facts ?? null, options: d.options, ref: d.ref, run: d.run, at: d.at,
    agentId: d.run ? runs.find((r) => r.run === d.run)?.backend?.agentId ?? null : null,
    maintainerOnly: Boolean(d.maintainerOnly), notifySupervisor: (d.notifySupervisor ?? d.notifyOverseer) !== false, recommendation: d.recommendation ?? null,
    context: decisionContext(d),
  }));

  const bindings = listBindings(state);
  const permissions = pendingPermissions(runs, lock, bindings, heldFilings(state));
  const supervisorInbox = supMode === "autopilot"
    ? buildSupervisorInbox({ mode: supMode, supervisorDoc, deadLetters: state.deadLetters.list(), sessionLock: lock, allDecisions: allDecisions(stateOf(dir)), permissions, snap, now, timeZone: config.report?.timeZone })
    : null;

  // A PR whose verifier job waits in the queue (a quota pause, no free slot) stays listed, with why it waits.
  const noVerdict = pendingReviewJobs({ config, gh: null, merges: readMerges(state) }, snap, runs, []).map((j) => {
    const pr = snap?.prs?.find((p) => p.number === j.pr);
    // The reviewer gate holds the verifier first; else the verifier's own admission refusal. selfClearing: only a quota
    // pause or a pause with an end time holds it, so it is no card for the maintainer.
    const gate = reviewHold(state, j.pr, j.issue ?? null);
    const refusal = gate ? null : queuedRefusal(dir, { role: "verifier", pr: j.pr });
    return { pr: j.pr, issue: j.issue ?? null, title: pr?.title ?? null, since: pr?.updated_at ?? null, waiting: gate ? gate.why : verifierRefusalText(dir, j.pr), selfClearing: Boolean(gate ? gate.selfClearing : refusal?.selfClearing) };
  });
  const queue = readMergeQueue(state);
  const bindingByIssue = new Map(bindings.map((b) => [b.issue, b]));
  const toApprove = (snap?.prs || [])
    .filter((p) => {
      const labels = labelNames(p);
      if (p.isDraft || labels.includes("Working")) return false;
      const issue = issueFromBranch(config.branchPrefix, p.headRefName || "");
      const verdict = verdictOf(p, labels, config);
      // The engine's own approval rule (a maintainer's newest review or approve command on the head): an approved PR
      // leaves toApprove even while its hold still says awaiting-approval (shared/review-placement.mjs).
      const approved = Boolean(approvalOf(p, config));
      const stateLabels = labels.filter((l) => l === REVIEW_STATE || l === DESIGN_STATE || l === WORKING_STATE || l === BLOCKED_STATE);
      const placed = placePrReview({
        pr: p.number,
        headSha: p.headRefOid ?? null,
        isDraft: false,
        states: stateLabels,
        checks: ciState(p),
        conflicting: p.mergeable === "CONFLICTING",
        verdict,
        approved,
        engine: {
          mergeQueue: queue,
          runs,
          queued,
          binding: issue != null ? bindingByIssue.get(issue) ?? null : null,
          review: readReview(state, p.number) ?? null,
          issues: issue != null ? [issue] : [],
        },
      });
      return placed.readyForReview;
    })
    .map((p) => ({ pr: p.number, title: p.title ?? null, head: shortSha(p.headRefOid) || null }));

  const active = activeByRole(runs);
  const capacity = [...new Set([...CAPACITY_ROLES, ...Object.keys(active)])].map((role) => ({ role, active: active[role] || 0, max: capacityFor(config, role) }));
  const windowRuns = runs.filter((r) => inWindow(r, now)).sort(newestFirst);
  const others = windowRuns.filter((r) => !isPinned(r));
  const kept = new Set(others.slice(0, PANEL_RUNS));
  const shownRuns = windowRuns.filter((r) => isPinned(r) || kept.has(r));

  const versionCheck = engineVersionCheck(health);
  // engine.version is judged live below; the cached engine check is left out too: the live header and alerts show engine health.
  const cachedFailed = (preflight?.results || []).filter((c) => !c.ok && c.id !== "engine.version" && c.id !== "engine" && c.id !== "state.version").map((c) => ({ id: c.id, level: c.level ?? "error", detail: c.detail ?? "", fix: c.fix ?? null, command: c.command ?? null }));
  const liveFailed = [versionCheck, stateWarningCheck(health)].filter((c) => c && !c.ok)
    .map((c) => ({ id: c.id, level: c.level ?? "error", detail: c.detail ?? "", fix: c.fix ?? null, command: c.command ?? null }));
  liveFailed.push(...configWarnEntry(config, cachedFailed, health));
  const panelPreflight = preflightOf(preflight, cachedFailed, liveFailed, now);
  const staleBrief = supervisorStale({ lock, supMode, quiet, now });

  return {
    v: 1,
    at: new Date(now).toISOString(),
    health,
    stale: health ? engineStale(health, now) : null,
    alerts: engineAlerts(health, now),
    // The supervisor the engine briefs (engine/supervisor-agent.mjs): the claiming session while its claim is fresh, else the
    // agent the engine created. online: either is there.
    supervisorMode: supMode,
    supervisorDeadLetters,
    supervisorInbox,
    supervisor: (lock || authorizePending || supWaiting || needsAuthorization || quiet || staleBrief) ? {
      id: lock?.id ?? null, host: lock?.host ?? null, since: lock?.since ?? null, seen: lock?.seen ?? null,
      agentId: (online ? online.paseoAgentId : null) || lock?.agent?.agentId || null,
      online: hasSupervisorAgent,
      ...(authorizePending ? { authorizePending: true } : {}),
      ...(needsAuthorization ? { needsAuthorization: true } : {}),
      ...(supWaiting ? { waiting: supWaiting } : {}),
      ...(quiet ? { quiet: quietBlock(quiet, config, dir, now) } : {}),
      ...(staleBrief ? { stale: staleBrief } : {}),
      ...(previousAgentId ? { previousAgentId } : {}),
      ...claimField(dir, online),
      // Only for the agent the engine created (not a claiming session): its provider and why it was chosen.
      ...((!online?.paseoAgentId || isEngineAgent(lock ?? online, online.paseoAgentId)) && lock?.agent?.providerReason ? { provider: lock.agent.provider ?? null, providerReason: lock.agent.providerReason } : {}),
    } : null,
    preflight: panelPreflight,
    nonBlocking: nonBlockingState(state, config),
    hostThrottle: hostThrottle(state, now),
    hostFseventsd: hostFseventsd(state, now),
    profile: { name: store?.selection().name ?? null, overrides: live.filter((e) => e.kind === "override").length },
    runtime: runtime.entries,
    runtimeError: runtime.error,
    // Work a maintainer or the supervisor paused (engine/work.mjs): apart from blocked work, with who, when and why.
    paused: pausedWork(store),
    // The standby supervisor's last status for the maintainer (apm-flow supervisor say), the engine's watch facts and the
    // per role x provider x model report rates (watch.mjs).
    narrative: readNarrative(dir),
    outbox: readOutbox(dir),
    watch: readWatch(dir),
    stalls: readStalls(state),
    models: reportRates(runs, now),
    decisions,
    permissions,
    noVerdict,
    toApprove,
    mergeQueue: queueView(state, now),
    runs: shownRuns.map((r) => slimRun(r, { config, dir, now: () => now }, snap)),
    // Raw times (epoch ms) of the issues opened and the PRs merged in the last LOCAL_DAY_MS: the board's sidebar counts "today"
    // in the client's own time zone, so the engine keeps no time-zone logic.
    day: {
      opened: Object.values(snap?.opened ?? {}).filter((t) => t >= now - LOCAL_DAY_MS),
      merged: state.events.since(now - LOCAL_DAY_MS, ["merged"]).map((e) => Date.parse(e.at)).filter(Number.isFinite),
    },
    // The window's size, how many of its runs `runs` leaves out and the cursor to read them from: the last run of the
    // newest 50 (`engine runs --rows --before <runsCursor>`).
    runsTotal: windowRuns.length,
    runsMore: windowRuns.length - shownRuns.length,
    runsCursor: others.length > PANEL_RUNS ? others[PANEL_RUNS - 1].run : null,
    attention: attentionRuns(runs).length,
    capacity,
    providers: providers(config, dir, runs, live.filter((e) => e.kind === "pause"), now),
    queue: queued.length,
    // Each job waiting in queue.json, with admission's refusal reasons: the board words them on the issue's card and the PR's row.
    queued: queuedForPanel({ config, dir, state, store, runs, bindings, now }),
    signals: pendingSignals(stateOf(dir)).length,
    promotions: recentPromotions(dir, now, RECENT_MS),
    relays: recentRelays(dir, now, RECENT_MS),
  };
}

const updatedOf = (r) => {
  const t = Date.parse(r?.times?.updated ?? "");
  return Number.isFinite(t) ? t : -Infinity;
};

// The run set the live panel and the attention read use: the indexed records
// (`runs.indexed`: the live runs plus the runs that are not yet routed, from the
// index only, no day folder is opened) merged with the card-facts rows, by run
// id, with the newer `times.updated` winning (a tie keeps the indexed record: a
// facts row can only be as old as the record it was written from). A missing,
// unreadable, versioned or stale facts file leaves the indexed records only,
// never a day folder scan.
export function liveRunSet(state, now = Date.now()) {
  const merged = new Map();
  for (const r of state.runs.indexed()) if (r?.run) merged.set(r.run, r);
  const facts = state.doc("card-facts").get(null);
  if (facts && facts.v === CARD_FACTS_VERSION && typeof facts.at === "string" && Array.isArray(facts.runs)) {
    const age = now - Date.parse(facts.at);
    // The facts carry the snapshot's time: an idle repository's snapshot may be as old as the live engine's limit.
    if (Number.isFinite(age) && age >= 0 && age <= snapshotReadMaxAgeMs(state.health.get(), now, CARD_FACTS_MAX_AGE_MS)) {
      for (const f of facts.runs) {
        if (typeof f?.run !== "string" || !f.run) continue;
        const old = merged.get(f.run);
        // Compact rows lack `model` and `result.summary`, which the slim row
        // schema requires: fill them so a facts row parses like a record.
        if (!old || updatedOf(f) > updatedOf(old)) merged.set(f.run, { model: null, ...f, result: f.result ? { status: f.result.status ?? null, summary: f.result.summary ?? null } : null });
      }
    }
  }
  return [...merged.values()];
}

const once = (fn) => {
  let done = false;
  let value;
  return () => (done ? value : (done = true, (value = fn())));
};

// The live panel's readers. Each one reads its facts on first use and keeps them, so a part builder pays only for the
// facts it asks for and `livePanelState` (all of them) reads each fact once.
function liveReads({ config, dir, state = filesState(dir), store = null, now = Date.now() }) {
  const st = stateOf(state?.runs ? state : dir);
  const c = { st, now };
  c.health = once(() => readHealth(dir));
  c.lock = once(() => readSession(dir));
  c.online = once(() => activeSession(dir, now));
  c.snap = once(() => readSnapshot(dir));
  c.runtime = once(() => runtimeEntries(store, now, c.snap()));
  c.live = once(() => c.runtime().entries.filter((e) => !e.expired));
  c.runs = once(() => liveRunSet(st, now));
  c.queued = once(() => readQueue(dir));
  c.supMode = once(() => supervisorModeOf(config, dir));
  c.supervisorDoc = once(() => st.doc("supervisor").get());
  c.allDecisions = once(() => allDecisions(st));
  c.stale = once(() => (c.health() ? engineStale(c.health(), now) : null));
  // The supervisor facts that need no quota read.
  c.supFacts = once(() => {
    const lock = c.lock();
    const supMode = c.supMode();
    const authorizePending = supMode === "autopilot" && Boolean(readMode(dir)?.authorizePending);
    const needsAuthorization = supMode === "autopilot" && !authorizePending && !readMode(dir)?.authorizedAgentId;
    const hasSupervisorAgent = Boolean(c.online() || lock?.agent?.agentId);
    const quiet = supMode === "idle" ? null : c.supervisorDoc()?.quiet ?? null;
    const staleBrief = supervisorStale({ lock, supMode, quiet, now });
    return { authorizePending, needsAuthorization, hasSupervisorAgent, quiet, staleBrief, shown: Boolean(lock || authorizePending || needsAuthorization || quiet || staleBrief) };
  });
  // `supervisor()?.online` without the quota check that `waiting` needs: a supervisor block that shows holds the agent flag.
  c.supervisorOnline = once(() => c.supFacts().shown && c.supFacts().hasSupervisorAgent);
  c.supervisor = once(() => {
    const lock = c.lock();
    const online = c.online();
    const supMode = c.supMode();
    const { authorizePending, needsAuthorization, hasSupervisorAgent, quiet, staleBrief, shown } = c.supFacts();
    const supWaiting = !hasSupervisorAgent && supMode !== "idle"
      && !supervisorCandidates(config).some((t) => supervisorAvailability({ config, store, dir, now: () => now }, now)(t))
      ? "quota"
      : null;
    const previousAgentId = lock?.previousAgent?.agentId ?? null;
    return (shown || supWaiting) ? {
      id: lock?.id ?? null, host: lock?.host ?? null, since: lock?.since ?? null, seen: lock?.seen ?? null,
      agentId: (online ? online.paseoAgentId : null) || lock?.agent?.agentId || null,
      online: hasSupervisorAgent,
      ...(authorizePending ? { authorizePending: true } : {}),
      ...(needsAuthorization ? { needsAuthorization: true } : {}),
      ...(supWaiting ? { waiting: supWaiting } : {}),
      ...(quiet ? { quiet: quietBlock(quiet, config, dir, now) } : {}),
      ...(staleBrief ? { stale: staleBrief } : {}),
      ...(previousAgentId ? { previousAgentId } : {}),
      ...claimField(dir, online),
      ...((!online?.paseoAgentId || isEngineAgent(lock ?? online, online.paseoAgentId)) && lock?.agent?.providerReason ? { provider: lock.agent.provider ?? null, providerReason: lock.agent.providerReason } : {}),
    } : null;
  });
  c.supervisorDeadLetters = once(() => {
    const supervisorDoc = c.supervisorDoc();
    return new Set(st.deadLetters.list().map((d) => d.id).filter((id) => {
      const item = supervisorDoc?.ledger?.[id];
      return item?.dead && !item.acked;
    })).size;
  });
  c.supervisorInbox = once(() => {
    const mode = c.supMode();
    if (mode !== "autopilot") return null;
    return buildSupervisorInbox({
      mode,
      supervisorDoc: c.supervisorDoc(),
      deadLetters: st.deadLetters.list(),
      sessionLock: c.lock(),
      allDecisions: c.allDecisions(),
      permissions: c.permissions(),
      snap: c.snap(),
      now,
      timeZone: config.report?.timeZone,
    });
  });
  c.decisions = once(() => {
    const snap = c.snap();
    const runs = c.runs();
    const decisionTitle = (d) => {
      if (d.title) return d.title;
      if (d.ref?.issue) {
        const issue = snap?.issues?.find((i) => i.number === d.ref.issue);
        if (issue?.title) return issue.title;
      }
      if (d.ref?.pr) {
        const pr = snap?.prs?.find((p) => p.number === d.ref.pr);
        if (pr?.title) return pr.title;
      }
      return null;
    };
    return showDecisions(openDecisions(st), c.supMode()).map((d) => ({
      id: d.id, kind: d.kind, ...(d.key ? { key: d.key } : {}), ...(d.target ? { target: d.target } : {}), title: decisionTitle(d), ...(d.titleMsg ? { titleMsg: d.titleMsg } : {}), question: refusedNote(d), ...(d.questionMsg ? { questionMsg: d.questionMsg } : {}), refused: refusedReason(d), facts: d.facts ?? null, options: d.options, ref: d.ref, run: d.run,
      at: d.at,
      agentId: d.run ? runs.find((r) => r.run === d.run)?.backend?.agentId ?? null : null,
      maintainerOnly: Boolean(d.maintainerOnly), notifySupervisor: (d.notifySupervisor ?? d.notifyOverseer) !== false, recommendation: d.recommendation ?? null,
      context: decisionContext(d),
    }));
  });
  c.bindings = once(() => listBindings(st));
  c.permissions = once(() => pendingPermissions(c.runs(), c.lock(), c.bindings(), heldFilings(st)));
  c.noVerdict = once(() => pendingReviewJobs({ config, gh: null, merges: readMerges(st) }, c.snap(), c.runs(), []).map((j) => {
    const pr = c.snap()?.prs?.find((p) => p.number === j.pr);
    const gate = reviewHold(st, j.pr, j.issue ?? null);
    const refusal = gate ? null : queuedRefusal(dir, { role: "verifier", pr: j.pr });
    return { pr: j.pr, issue: j.issue ?? null, title: pr?.title ?? null, since: pr?.updated_at ?? null, waiting: gate ? gate.why : verifierRefusalText(dir, j.pr), selfClearing: Boolean(gate ? gate.selfClearing : refusal?.selfClearing) };
  }));
  c.mergeRecord = once(() => readMergeQueue(st));
  c.dayMerged = once(() => (Array.isArray(c.mergeRecord()?.dayMerged) ? c.mergeRecord().dayMerged : []).filter((t) => Number.isFinite(t) && t >= now - LOCAL_DAY_MS));
  c.mergeQueue = once(() => {
    const view = queueViewOf(c.mergeRecord(), now);
    return view && "dayMerged" in view ? (({ dayMerged: _, ...rest }) => rest)(view) : view;
  });
  c.day = once(() => ({
    opened: Object.values(c.snap()?.opened ?? {}).filter((t) => t >= now - LOCAL_DAY_MS),
    merged: c.dayMerged(),
  }));
  c.toApprove = once(() => {
    const snap = c.snap();
    const queue = c.mergeRecord();
    const runs = c.runs();
    const queued = c.queued();
    const bindingByIssue = new Map(c.bindings().map((b) => [b.issue, b]));
    return (snap?.prs || [])
    .filter((p) => {
      const labels = labelNames(p);
      if (p.isDraft || labels.includes("Working")) return false;
      const issue = issueFromBranch(config.branchPrefix, p.headRefName || "");
      const verdict = verdictOf(p, labels, config);
      const approved = Boolean(approvalOf(p, config));
      const stateLabels = labels.filter((l) => l === REVIEW_STATE || l === DESIGN_STATE || l === WORKING_STATE || l === BLOCKED_STATE);
      const placed = placePrReview({
        pr: p.number,
        headSha: p.headRefOid ?? null,
        isDraft: false,
        states: stateLabels,
        checks: ciState(p),
        conflicting: p.mergeable === "CONFLICTING",
        verdict,
        approved,
        engine: {
          mergeQueue: queue,
          runs,
          queued,
          binding: issue != null ? bindingByIssue.get(issue) ?? null : null,
          review: readReview(st, p.number) ?? null,
          issues: issue != null ? [issue] : [],
        },
      });
      return placed.readyForReview;
    })
    .map((p) => ({ pr: p.number, title: p.title ?? null, head: shortSha(p.headRefOid) || null }));
  });
  c.capacity = once(() => {
    const active = activeByRole(c.runs());
    return [...new Set([...CAPACITY_ROLES, ...Object.keys(active)])].map((role) => ({ role, active: active[role] || 0, max: capacityFor(config, role) }));
  });
  c.preflight = once(() => {
    const preflight = st.doc("preflight").get();
    const versionCheck = engineVersionCheck(c.health());
    const cachedFailed = (preflight?.results || []).filter((x) => !x.ok && x.id !== "engine.version" && x.id !== "engine" && x.id !== "state.version").map((x) => ({ id: x.id, level: x.level ?? "error", detail: x.detail ?? "", fix: x.fix ?? null, command: x.command ?? null }));
    const liveFailed = [versionCheck, stateWarningCheck(c.health())].filter((x) => x && !x.ok)
      .map((x) => ({ id: x.id, level: x.level ?? "error", detail: x.detail ?? "", fix: x.fix ?? null, command: x.command ?? null }));
    liveFailed.push(...configWarnEntry(config, cachedFailed, c.health()));
    return preflightOf(preflight, cachedFailed, liveFailed, now);
  });
  c.profile = once(() => ({ name: store?.selection().name ?? null, overrides: c.live().filter((e) => e.kind === "override").length }));
  c.providers = once(() => providers(config, dir, c.runs(), c.live().filter((e) => e.kind === "pause"), now));
  c.liveRuns = once(() => c.runs().filter(isActive).length);
  // An unexpired all-provider pause, from the pause entries alone: no entry list, no hold titles (the runtime part builds those).
  c.paused = once(() => {
    if (!store) return false;
    try {
      return store.runtime({ includeExpired: true }).some((e) => e.kind === "pause" && !e.provider && !(typeof e.until === "string" && Date.parse(e.until) <= now));
    } catch (e) {
      ignore("an unreadable runtime file: runtimeEntries reports it, and no pause shows", e);
      return false;
    }
  });
  c.head = once(() => ({ v: 1, live: true, at: new Date(now).toISOString() }));
  c.nonBlocking = once(() => nonBlockingState(st, config));
  c.hostThrottle = once(() => hostThrottle(st, now));
  c.hostFseventsd = once(() => hostFseventsd(st, now));
  c.queuedList = once(() => queuedForPanel({ config, dir, state: st, store, runs: c.runs(), bindings: c.bindings(), now }));
  c.attention = once(() => attentionRuns(c.runs()).length);
  c.models = once(() => reportRates(c.runs(), now));
  c.alerts = once(() => engineAlerts(c.health(), now));
  return c;
}

// The live panel's read model for one part (`engine panel --live --part <name>`, the `panel-<name>` ops of `engine serve`).
// Each part holds the fields of `livePanelState` that one board subscription reads, with the same values, and computes
// only those. The status part adds `liveRuns`, the count of live runs.
export function liveStatusPart(input) {
  const c = liveReads(input);
  return {
    ...c.head(),
    health: c.health(),
    stale: c.stale(),
    alerts: c.alerts(),
    supervisorMode: c.supMode(),
    supervisorDeadLetters: c.supervisorDeadLetters(),
    supervisor: c.supervisor(),
    preflight: c.preflight(),
    nonBlocking: c.nonBlocking(),
    hostThrottle: c.hostThrottle(),
    hostFseventsd: c.hostFseventsd(),
    profile: c.profile(),
    runtime: c.runtime().entries,
    narrative: readNarrative(input.dir),
    outbox: readOutbox(input.dir),
    watch: readWatch(input.dir),
    models: c.models(),
    decisions: c.decisions(),
    permissions: c.permissions(),
    mergeQueue: c.mergeQueue(),
    liveRuns: c.liveRuns(),
    attention: c.attention(),
    capacity: c.capacity(),
    providers: c.providers(),
    queue: c.queued().length,
  };
}

// The follow-up records for the board: no `question` and no `hints` (the board shows titles and reports).
const followUpRows = (st) => listFollowUps(st).map((f) => ({
  id: f.id, title: f.title, subject: f.subject, schedule: f.schedule, scheduleOn: f.scheduleOn, nextReportAt: f.nextReportAt, lastSkip: f.lastSkip, seenAt: f.seenAt, reports: f.reports,
}));

export function liveInboxPart(input) {
  const c = liveReads(input);
  return { ...c.head(), followUps: followUpRows(c.st), decisions: c.decisions(), permissions: c.permissions(), noVerdict: c.noVerdict(), mergeQueue: c.mergeQueue(), supervisorMode: c.supMode(), supervisorInbox: c.supervisorInbox() };
}

export function liveRunsPart(input) {
  const c = liveReads(input);
  const shownRuns = [...c.runs()].sort(newestFirst);
  return {
    ...c.head(),
    runs: shownRuns.map((r) => slimRun(r, { config: input.config, dir: input.dir, now: () => c.now }, c.snap())),
    runsTotal: shownRuns.length,
    runsMore: 0,
    runsCursor: null,
    queued: c.queuedList(),
  };
}

export function liveRuntimePart(input) {
  const c = liveReads(input);
  return { ...c.head(), runtime: c.runtime().entries, runtimeError: c.runtime().error };
}

// What the board's sidebar totals for one repository: no run rows, no models, no providers and no runtime list. It
// reads the live run set (the index and the card facts) for its counts. `paused`: an unexpired all-provider pause.
// `supervisorDecisions`: the open decisions routed to the supervisor.
export function liveSidebarPart(input) {
  const c = liveReads(input);
  const decisions = c.decisions();
  return {
    ...c.head(),
    stale: c.stale(),
    paused: c.paused(),
    supervisorMode: c.supMode(),
    supervisorOnline: c.supervisorOnline(),
    decisions: decisions.length,
    supervisorDecisions: decisions.filter((d) => d.notifySupervisor).length,
    toApprove: c.toApprove().length,
    runs: c.liveRuns(),
    day: c.day(),
  };
}

export const LIVE_PARTS = { status: liveStatusPart, inbox: liveInboxPart, runs: liveRunsPart, runtime: liveRuntimePart, sidebar: liveSidebarPart };

// What `engine panel` prints: the full panel, the live panel (`live`) or one part of the live panel (`part`, which needs
// `live`). A wrong `--part` throws an error with `usage` set, for the command to report.
export function panelOutput(input, { live, part }) {
  const usage = (message) => Object.assign(new Error(message), { usage: true });
  if (part !== null && !live) throw usage("engine panel: --part needs --live");
  if (part !== null && !Object.hasOwn(LIVE_PARTS, part)) throw usage(`engine panel: --part is one of ${Object.keys(LIVE_PARTS).join(", ")}`);
  if (part !== null) return LIVE_PARTS[part](input);
  return live ? livePanelState(input) : panelState(input);
}

// The live panel's read model: the same Engine data, live rows, queue jobs,
// capacity and action counts as `panelState`, but built from `liveRunSet`
// only. It opens no run day folder and reads no event: `day.merged` is
// populated from `merge-queue.json`'s `dayMerged`, `promotions` and `relays`
// are empty, `models` covers the live set only,
// `mergeQueue` is the queue view of the cached record (`queueViewOf`) without `dayMerged`, and the history
// fields carry the live count with a null cursor (`runsMore: 0`).
export function livePanelState(input) {
  const c = liveReads(input);
  const { config, dir, store = null } = input;
  const shownRuns = [...c.runs()].sort(newestFirst);
  return {
    ...c.head(),
    health: c.health(),
    stale: c.stale(),
    alerts: c.alerts(),
    supervisorMode: c.supMode(),
    supervisorDeadLetters: c.supervisorDeadLetters(),
    supervisorInbox: c.supervisorInbox(),
    followUps: followUpRows(c.st),
    supervisor: c.supervisor(),
    preflight: c.preflight(),
    nonBlocking: c.nonBlocking(),
    hostThrottle: c.hostThrottle(),
    hostFseventsd: c.hostFseventsd(),
    profile: c.profile(),
    runtime: c.runtime().entries,
    runtimeError: c.runtime().error,
    paused: pausedWork(store),
    narrative: readNarrative(dir),
    outbox: readOutbox(dir),
    watch: readWatch(dir),
    stalls: readStalls(c.st),
    models: c.models(),
    decisions: c.decisions(),
    permissions: c.permissions(),
    noVerdict: c.noVerdict(),
    toApprove: c.toApprove(),
    mergeQueue: c.mergeQueue(),
    runs: shownRuns.map((r) => slimRun(r, { config, dir, now: () => c.now }, c.snap())),
    day: c.day(),
    runsTotal: shownRuns.length,
    runsMore: 0,
    runsCursor: null,
    attention: c.attention(),
    capacity: c.capacity(),
    providers: c.providers(),
    queue: c.queued().length,
    queued: c.queuedList(),
    signals: pendingSignals(c.st).length,
    promotions: [],
    relays: [],
  };
}
