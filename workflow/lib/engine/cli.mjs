// What bin/apm-flow.mjs needs from the engine: the engine as the CLI runs it and the text the commands print.
import { ignore } from "../../../shared/ignore.mjs";
import { listBindings, refusedEntries } from "./implementers.mjs";
import { repoSlug } from "../state.mjs";
import { failures, runDoctor, skillsDrift } from "../doctor.mjs";
import { engineVersionCheck, stateWarningCheck } from "../preflight.mjs";
import { VERSION } from "../skills.mjs";
import { cancelRun, handOffIssues, handOffQueued, handOffRun, pickHandoffTarget, pinnedHandoffs, queuedHandoffs } from "./control.mjs";
import { DEFAULT_BACKEND_KIND, isBackendKind, withBackend } from "./backends/factory.mjs";
import { answerSupervisorPermission } from "./supervisor-agent.mjs";
import { readSession } from "../supervisor-session.mjs";
import { answerPermission, formatPermissionAnswer, parseAnswersOption, parseDraftOption, resolvePermissionTarget } from "./permissions.mjs";
import { readFiling } from "./filings.mjs";
import { allDecisions, decisionTarget, describeDecision, openDecisions } from "./decisions.mjs";
import { ACTIVE_STATES, readRun } from "./runs.mjs";

// Everything that waits on a subscription (waits.mjs: implementer bindings and planner, reviewer and verifier runs), for `apm-flow status`.
export { listWaits } from "./waits.mjs";
import { botGh, makePublisher } from "./publisher.mjs";
import { pendingSignals } from "./signals.mjs";
import { ghMergedFacts } from "./merge.mjs";
import { createLauncher } from "./launcher.mjs";
import { freshSnapshot, readSnapshot, refreshSnapshot } from "./snapshot.mjs";
import { decide, formatPolicy, isActive, readActivity } from "./snapshot-policy.mjs";
import { filesState, stateOf } from "./state/index.mjs";
import { readFseventsdRss, readHostLoad } from "./host-load.mjs";
import { quiesced } from "./quiesce.mjs";
export { filesState, stateOf };
import { exportAll, formatRange } from "./state/common.mjs";

// `apm-flow state export`: every record kind of the state in `dir`, as one JSON document.
export const exportState = (dir, store = null) => JSON.stringify(exportAll(stateOf(dir), store), null, 2);
import { DEFAULT_INTERVAL_SECONDS, DEFAULT_MIN_TICK_GAP_SECONDS, DEFAULT_SLOW_TICK_SECONDS, engineAlerts, readHealth, readQueue } from "./tick.mjs";

// The engine `apm-flow engine tick` runs. Without a backend it starts nothing: admitted work becomes a `ready` signal.
// With one (`engine tick --paseo`, how the board's engine host runs every tick) the launcher starts admitted work on
// it, and the engine merges approved PRs with the bot identity (merge.mjs). The publisher posts reports with the bot
// identity (botGh, or `publishGh` when given) and archives agents on the backend. The runtime layer comes from store; the snapshot is refreshed from GitHub unless refresh is false or
// snapshotMaxAgeMs > 0 and the cached snapshot.json is still within that age.
//
// snapshotMode ("webhook", "no-webhook" or "forced", from the engine host: snapshot-policy.mjs) hands the reuse decision to the
// snapshot policy and overrides snapshotMaxAgeMs. Without it the flags decide, as they always did.
export function cliEngine(config, gh, dir, { store = null, refresh = true, snapshotMaxAgeMs = 0, snapshotMode = null, readIdentity = null, now = () => Date.now(), backend = null, launcherDeps = {}, publishGh = null } = {}) {
  const backends = backend ? { [backend.kind]: backend } : {};
  const repo = repoSlug(config.root);
  const identity = readIdentity ?? (config.identity === "app" ? "app" : "user");
  // The storage interface (state/): the engine's records are read and written through it.
  // The state object the directory keeps (stateOf), so `stateOf(engine.dir)` in the tick's steps is this object and shares its run cache.
  const state = stateOf(dir, { store, now });
  const intervalSeconds = config.engine?.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS;
  // What the snapshot policy decided and the read did in this tick; tick.mjs turns it into the engine.json record.
  const policy = { mode: snapshotMode, decision: null, outcome: null, reconciled: false };
  const readSnapshotNow = (maxAgeMs, { force = false } = {}) => {
    const cached = !force && maxAgeMs > 0 ? freshSnapshot(dir, { repo, maxAgeMs, now: now() }) : null;
    if (cached) { policy.outcome = "cache"; return cached; }
    // A read that replaces a snapshot which aged out is the routine refresh the back-off counts; the first read of all ("cold") is not.
    const aged = !force && readSnapshot(dir)?.repo === repo;
    const snap = refreshSnapshot(dir, gh, config.root, { now, identity });
    policy.outcome = aged ? "refreshed" : "cold";
    return snap;
  };
  const refreshSnapshotByPolicy = ({ force = false } = {}) => {
    // Without a mode (an older host, a hand-run tick) the flags decide and `force` changes nothing, as before.
    if (!snapshotMode) return readSnapshotNow(snapshotMaxAgeMs);
    if (force) policy.reconciled = true;
    // The current config and repository state decide, at the moment of the read.
    policy.decision = decide({ mode: snapshotMode, active: isActive(readActivity(state)), prev: state.health.get()?.snapshotPolicy ?? null, config, intervalSeconds });
    return readSnapshotNow(policy.decision.maxAgeSec * 1000, { force });
  };
  return {
    dir, config, store, repo, now, gh,
    state,
    snapshotPolicy: policy,
    snapshotFlags: { refresh, maxAgeMs: snapshotMaxAgeMs },
    backends,
    launcher: backend ? createLauncher(config, dir, { state, backend: backend.kind, ...launcherDeps }) : null,
    publisher: makePublisher({ config, gh: publishGh ?? (() => botGh(config)), backends, store }),
    // The gh layer the engine uses for the quota Blocked restore; resolved lazily, only after a run resumes.
    quotaGh: publishGh ?? (() => botGh(config)),
    promoteGh: backend ? (publishGh ?? (() => botGh(config))) : null,
    // The engine merges only when it runs work (the engine host's ticks): a bare `engine tick` changes no PR.
    mergeGh: backend ? (publishGh ?? (() => botGh(config))) : null,
    // Likewise only the engine host removes the worktrees of closed issues (cleanup.mjs).
    cleanup: Boolean(backend),
    // And only the engine host reads the host load (host-load.mjs).
    hostReading: backend ? readHostLoad : null,
    fseventsdReading: backend ? readFseventsdRss : null,
    // refresh({ force: true }) is the read inside the tick after routing changed GitHub: never the cache.
    github: refresh ? { refresh: refreshSnapshotByPolicy } : null,
    mergedFacts: gh ? ghMergedFacts(gh) : null,
    skillsDrift: () => skillsDrift(config, config.root),
    offlineDoctorOk: () => failures(runDoctor({ cwd: config.root, offline: true, dir })).length === 0,
    intervalSeconds,
    minTickGapSeconds: config.engine?.minTickGapSeconds ?? DEFAULT_MIN_TICK_GAP_SECONDS,
    slowTickSeconds: config.engine?.slowTickSeconds ?? DEFAULT_SLOW_TICK_SECONDS,
  };
}

const age = (iso, now) => {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
};
const target = (r) => [r.ref?.issue ? `#${r.ref.issue}` : null, r.ref?.pr ? `PR #${r.ref.pr}` : null].filter(Boolean).join(" ") || "-";

export function formatRun(r, now = Date.now()) {
  const handle = r.backend?.agentId ? `agent ${String(r.backend.agentId).slice(0, 8)}` : r.backend?.kind ?? "-";
  const res = r.result ? ` · ${r.result.status} -> ${r.result.next}` : "";
  const stateText = r.state === "suspended" && (r.queueReason || r.suspension)
    ? (() => {
        const q = r.queueReason ?? r.suspension;
        const when = q.resetsAt ?? q.retryAt;
        const clock = when ? `, resets ${new Date(when).toISOString().slice(11, 16)}` : "";
        return `${q.substate ?? "queued: quota"} (${q.pool}${clock})`;
      })()
    : r.state;
  return `${r.run}  ${target(r)} ${r.role} ${stateText}${res} · ${r.provider || "-"} · ${handle} · attempt ${r.attempt ?? 1} · ${age(r.times?.updated || r.times?.admitted, now)} ago${r.note ? ` · ${r.note}` : ""}`;
}

// The runs that need someone: lost, no_report and failed runs not yet retried or answered, and waiting ones.
export const attentionRuns = (runs) => runs.filter((r) => (["lost", "no_report", "failed"].includes(r.state) && !r.routed) || r.state === "waiting");

// Recent Backlog promotions from the event log (newest first), for `apm-flow status` and the APM panel.
export function recentPromotions(dir, now = Date.now(), windowMs = 24 * 3600_000) {
  return stateOf(dir).events.read({ kind: "backlog.promote", since: new Date(now - windowMs).toISOString() })
    .filter((e) => e.issue)
    .map((e) => ({ at: e.at, issue: e.issue, title: e.title ?? null, why: e.why ?? "", quota: e.quota ?? "" }))
    .reverse();
}

export function formatPromotion(p, now = Date.now()) {
  const what = p.title ? `#${p.issue} ${p.title}` : `#${p.issue}`;
  return `${what} · ${p.why}${p.quota ? ` · ${p.quota}` : ""} · ${age(p.at, now)} ago`;
}

// The follow-up id of a follow-up report job; the board shows Queued on that item from it.
const followUpOf = (e) => e.job?.followUp ?? e.followUp ?? null;

const withQueuedFacts = (entry, e) => {
  if (!Array.isArray(e.reasonFacts)) return entry;
  return { ...entry, reasonFacts: e.reasonFacts };
};
export function normalizeQueued(entries) {
  return (entries || []).map((e) => withQueuedFacts({
    role: e.job?.role ?? e.role ?? null,
    phase: e.job?.phase ?? e.phase ?? null,
    issue: e.job?.issue ?? e.issue ?? null,
    pr: e.job?.pr ?? e.pr ?? null,
    followUp: followUpOf(e),
    attempt: e.job?.attempt ?? e.attempt ?? 1,
    at: e.at ?? null,
    reasons: Array.isArray(e.reasons) ? e.reasons : [],
    selfClearing: Array.isArray(e.reasons) && e.reasons.length > 0 && Boolean(e.selfClearing),
  }, e));
}

// What waits to start: the queue.json jobs, then each bound implementer whose waiting events admission refused (its
// `refusal`, implementers.mjs). Those events are never jobs in queue.json, so nothing is counted twice.
export const queuedList = (dir) => [...normalizeQueued(readQueue(dir)), ...refusedEntries(listBindings(stateOf(dir)))];

export function formatQueuedJob(entry) {
  const q = entry?.job ? normalizeQueued([entry])[0] : entry;
  const role = q?.role ?? "job";
  const who = q?.phase ? `${role} (${q.phase})` : role;
  const what = [q?.issue ? `#${q.issue}` : null, q?.pr ? `PR #${q.pr}` : null].filter(Boolean).join(" ") || "-";
  const reasons = Array.isArray(q?.reasons) && q.reasons.length ? q.reasons.join("; ") : "waiting for a tick";
  return `${who} ${what}: ${reasons}${q?.selfClearing ? " (self-clearing)" : ""}`;
}

export function formatStatusSections({ dir, live, attention, queued, pauses, stoppedRuns, held, promotions, currentVersion = VERSION }) {
  const v = engineVersionCheck(readHealth(dir), currentVersion, quiesced(dir));
  const s = stateWarningCheck(readHealth(dir));
  const driftText = `${v && !v.ok ? `\n\nEngine version drift:\n  ${v.detail}\n  fix: ${v.fix}` : ""}${s ? `\n\nState version:\n  ${s.detail}\n  fix: ${s.fix}` : ""}`;
  const liveText = live.length ? `\n\nRuns:\n${live.map((r) => `  ${formatRun(r)}`).join("\n")}` : "";
  const runsText = attention.length ? `\n\nRuns needing attention:\n${attention.map((r) => `  ${formatRun(r)}`).join("\n")}` : "";
  const queuedText = queued.length ? `\n\nQueued:\n${queued.map((q) => `  ${formatQueuedJob(q)}`).join("\n")}` : "";
  const pausedText = pauses.length ? `\n\nPaused:\n${pauses.map((p) => `  ${p}`).join("\n")}` : "";
  const stoppedText = stoppedRuns.length
    ? `\n\nStopped by hard off (requeued on resume):\n${stoppedRuns.map((s) => `  ${s.run}  ${s.role}${s.phase ? ` (${s.phase})` : ""}  ${s.pr ? `PR #${s.pr}` : `#${s.issue}`}`).join("\n")}`
    : "";
  const heldText = held.some((h) => !h.paused) ? `\n\nHeld:\n${held.filter((h) => !h.paused).map((h) => `  ${h.pr ? `PR #${h.pr}` : `#${h.issue}`}: ${h.reason}`).join("\n")}` : "";
  const promotedText = promotions.length ? `\n\nPromoted from Backlog (24 h):\n${promotions.map((p) => `  ${formatPromotion(p)}`).join("\n")}` : "";
  return { driftText, liveText, runsText, queuedText, pausedText, stoppedText, heldText, promotedText };
}

export function formatEngineStatus(dir, runs, now = Date.now(), { currentVersion = VERSION } = {}) {
  const h = readHealth(dir);
  const counts = {};
  for (const r of runs) counts[r.state] = (counts[r.state] || 0) + 1;
  const rl = h?.rateLimit;
  const backoff = h?.rateLimitBackoff;
  const until = (iso) => {
    const s = Math.max(0, Math.round((Date.parse(iso) - now) / 1000));
    return s < 120 ? `${s}s` : `${Math.round(s / 60)}m`;
  };
  const ghLine = backoff?.until && Date.parse(backoff.until) > now
    ? `GitHub       rate limited until ${backoff.until} (in ${until(backoff.until)})${rl?.identity ? ` (${rl.identity})` : ""}`
    : rl
      ? `GitHub       ${rl.remaining}/${rl.limit} GraphQL${rl.identity ? ` (${rl.identity})` : ""}${rl.resetAt ? ` · resets in ${until(rl.resetAt)}` : ""}`
      : null;
  const quiet = quiesced(dir, now);
  const versionCheck = engineVersionCheck(h, currentVersion, quiet);
  const versionLine = versionCheck && !versionCheck.ok ? `Version      ${versionCheck.detail} · fix: ${versionCheck.fix}` : null;
  const queued = queuedList(dir);
  const slowest = Object.entries(h?.steps ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 3);
  const lines = [
    h ? `Engine       last tick ${age(h.lastTick, now)} ago on ${h.host} (${h.durationMs} ms)${engineAlerts(h, now).map((a) => ` · ${a.text}`).join("")}${h.error ? ` · error: ${h.error}` : ""}` : "Engine       no tick yet (apm-flow engine tick)",
    ...(slowest.length ? [`Slowest      ${slowest.map(([n, ms]) => `${n} ${ms} ms`).join(" · ")}`] : []),
    ...(h?.gh ? [`gh calls     ${h.gh.calls} calls · ${h.gh.ms} ms (last tick)`] : []),
    ...(quiet ? [`Quiesced     until ${quiet.until}${quiet.reason ? ` (${quiet.reason})` : ""}: no tick runs a step`] : []),
    ...(versionLine ? [versionLine] : []),
    ...(h?.stateWarning ? [`State        ${h.stateWarning}`] : []),
    `Snapshot   ${h?.snapshotAt ? `${age(h.snapshotAt, now)} old` : "none"}${formatPolicy(h?.snapshotPolicy) ? ` · ${formatPolicy(h.snapshotPolicy)}` : ""}`,
    ...(ghLine ? [ghLine] : []),
    `Runs         ${Object.keys(counts).length ? Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") : "none"}`,
    `Queue        ${queued.length} job(s) waiting to start`,
    ...queued.map((q) => `  ${formatQueuedJob(q)}`),
    `Signals      ${pendingSignals(stateOf(dir)).length} pending`,
    `Decisions    ${openDecisions(stateOf(dir)).length} open`,
  ];
  return lines.join("\n");
}

// The dispatch-wide pause as `status` shows it: { off, dispatchLine }. `off` is the structured state (on, no-new, draining,
// off), `dispatchLine` the one-line text (null when dispatch is on). store: the runtime layer; gates: runtimeGates(store);
// live: the live runs. Unreadable runtime records show dispatch as not paused.
export function dispatchStatus(store, gates, live) {
  let dispatchPause = null;
  try {
    dispatchPause = store.runtime({ kind: "pause" }).find((e) => !e.provider) ?? null;
  } catch (e) {
    ignore("runtime records unreadable: dispatch is shown as not paused", e);
  }
  const off = dispatchPause
    ? {
        state: dispatchPause.noNew ? "no-new" : !dispatchPause.hard && live.length > 0 ? "draining" : "off",
        since: dispatchPause.at,
        by: dispatchPause.by,
        reason: dispatchPause.reason ?? null,
        hard: Boolean(dispatchPause.hard),
        noNew: Boolean(dispatchPause.noNew),
        until: dispatchPause.until ?? null,
        drainingRuns: !dispatchPause.hard ? live.length : 0,
        stopped: Array.isArray(dispatchPause.stopped) ? dispatchPause.stopped : [],
      }
    : { state: "on", stopped: [] };
  const dispatchLine = dispatchPause
    ? off.state === "no-new"
      ? `dispatch: no new work (finishing in-flight${live.length ? `, ${live.length} ${live.length === 1 ? "run" : "runs"} active` : ""}, since ${dispatchPause.at} by ${dispatchPause.by}${dispatchPause.reason ? `: ${dispatchPause.reason}` : ""})`
      : off.state === "draining"
        ? `dispatch: draining (${live.length} ${live.length === 1 ? "run" : "runs"} left, since ${dispatchPause.at} by ${dispatchPause.by}${dispatchPause.reason ? `: ${dispatchPause.reason}` : ""})`
        : `dispatch: off since ${dispatchPause.at} by ${dispatchPause.by}${dispatchPause.hard ? " (hard off)" : ""}${dispatchPause.reason ? `: ${dispatchPause.reason}` : ""}`
    : gates.paused.all
      ? `dispatch: ${gates.paused.all}`
      : null;
  return { off, dispatchLine };
}

export function formatDecision(d) {
  if (d.status === "open") {
    const base = describeDecision(d);
    const last = d.rejections?.at(-1) ?? d.voided ?? null;
    if (!last) return base;
    const by = last.answer?.by ? ` by ${last.answer.by}` : "";
    const opt = last.answer?.option ? ` "${last.answer.option}"` : "";
    return `${base} Last rejected:${opt}${by} (${last.reason}).`;
  }
  return d.status === "dismissed"
    ? `${d.id} dismissed: ${d.dismissed?.reason ?? "resolved"} · ${decisionTarget(d)}: ${d.question}`
    : d.status === "superseded"
    ? `${d.id} superseded by ${d.supersededBy} · ${decisionTarget(d)}: ${d.question}`
    : `${d.id} ${d.status}: ${d.answer?.option}${d.answer?.note ? ` (${d.answer.note})` : ""} by ${d.answer?.by ?? "-"} · ${decisionTarget(d)}: ${d.question}`;
}

export function formatDecisions(dir, { all = false } = {}) {
  const ds = all ? allDecisions(stateOf(dir)) : openDecisions(stateOf(dir));
  if (!ds.length) return all ? `no decision requests\n${formatRange(stateOf(dir).range())}` : "no open decision requests";
  return ds.map(formatDecision).join("\n") + (all ? `\n${formatRange(stateOf(dir).range())}` : "");
}

// One line per pending permission request, newest first; native questions include their prompts, choices, and any delivery error.
export function formatAsks(asks) {
  if (!asks.length) return "no pending permission requests";
  return asks.map((a) => {
    if (a.kind === "question" && a.question?.questions?.length) {
      const head = `${a.run} ${a.request} ${a.role} · question · since ${a.at ?? "-"}${a.agentId ? ` · agent ${a.agentId}` : ""}`;
      const qs = a.question.questions.map((q) => {
        const mode = q.multiSelect ? "multi-select" : "single-select";
        const opts = q.options?.length ? q.options.map((o) => (o.description ? `${o.label} (${o.description})` : o.label)).join(" | ") : "free-text only";
        return `  Q: ${q.header ? `[${q.header}] ` : ""}${q.question} [${mode}${q.allowFreeText === false ? "" : ", free-text"}] -> ${opts}`;
      }).join("\n");
      const err = a.deliveryError ? `\n  delivery error (${a.deliveryError.at}): ${a.deliveryError.message}` : "";
      return `${head}\n${qs}${err}`;
    }
    return `${a.run} ${a.request} ${a.role} · ${a.subject ?? "-"} · rule ${a.rule ?? "-"} · since ${a.at ?? "-"}${a.agentId ? ` · agent ${a.agentId}` : ""}${a.cwd ? ` · cwd ${a.cwd}` : ""}${a.held ? ` · held ${a.held}${a.heldWhy ? `: ${a.heldWhy}` : ""}` : ""}`;
  }).join("\n");
}

import { nonBlockingState, parseWaitMinutes, setNonBlocking } from "./non-blocking.mjs";

export function formatNonBlocking(nb) {
  const state = nb.enabled ? "on" : "off";
  const meta = nb.updatedAt ? ` (${nb.source}, updated ${nb.updatedAt}${nb.updatedBy ? ` by ${nb.updatedBy}` : ""})` : ` (${nb.source})`;
  return `non-blocking: ${state} · wait ${nb.waitMinutes}m${meta}`;
}

export function runNonBlockingCli({ on, off, wait, by, json, loadCtx, stateDirOf, primaryRootOf, byLoginOf, fail }) {
  if (on && off) fail("cannot pass both --on and --off");
  if (wait !== null) {
    try { parseWaitMinutes(wait); } catch (e) { fail(e.message); }
  }
  const { config } = loadCtx();
  const dir = stateDirOf(primaryRootOf(config.root));
  const actor = by || byLoginOf(config.root);
  const nb = (on || off || wait !== null)
    ? setNonBlocking(dir, config, { ...(on ? { enabled: true } : off ? { enabled: false } : {}), ...(wait !== null ? { waitMinutes: wait } : {}), by: actor })
    : nonBlockingState(dir, config);
  return json ? JSON.stringify(nb) : formatNonBlocking(nb);
}

// `engine handoff --issue <n> | --from <provider> | --job <key> | --pr <n> [--to <provider>] [--yes] [--json]`: lists the
// issues pinned to a provider that cannot take work (--issue, --from) and the queued jobs fixed to one (--job, --pr, and
// --issue too), or with `yes` moves them. It moves bindings and queue entries only (no agent is archived), so it needs
// no Paseo connection. Returns the text to print and the exit code: a failed move gives 1.
export function runHandoffCli(args) {
  const code = { value: 0 };
  const text = handoffText(args, code);
  return { text, code: code.value };
}

const HANDOFF_ERRORS = ["NO_BINDING", "NOT_STUCK", "NO_TARGET", "PAUSED", "NO_JOB"];

// The checked selectors of `engine handoff` and the line for "nothing is stuck".
function handoffSelection({ issue, from, runId, job, pr, fail }) {
  if ([issue, from, runId, job, pr].filter(Boolean).length !== 1) fail("engine handoff takes exactly one of <run>, --issue <n>, --from <provider>, --job <key> and --pr <n>");
  const n = issue ? Number(issue) : null;
  if (issue && !(Number.isInteger(n) && n > 0)) fail(`--issue takes an issue number, not "${issue}"`);
  const prNum = pr ? Number(pr) : null;
  if (pr && !(Number.isInteger(prNum) && prNum > 0)) fail(`--pr takes a PR number, not "${pr}"`);
  const nones = { from: `no issue pinned to ${from} is stuck`, job: `${job} is not stuck`, issue: `no issue or queued job of #${n} is stuck`, pr: `no issue or queued job of PR #${prNum} is stuck` };
  return { n, prNum, none: nones[["from", "job", "issue", "pr"].find((k) => ({ from, job, issue, pr })[k])] };
}

// What `--yes` did, one line each: a binding by its issue, a queued job by its key.
const handoffMoved = (res) => res.map((r) => {
  const name = r.key ?? `#${r.issue}`;
  return r.error ? `${name}: not moved (${r.error})` : `${name}: ${r.from} -> ${r.to}${r.available ? "" : " (it cannot take work yet either; the work waits there)"}`;
}).join("\n");

// The listing without --yes: the bindings, then the queued jobs, each with where it would move to.
function handoffListing({ shown, shownJobs }) {
  const would = (r) => `Would move to ${r.target ?? "nothing (no other provider has quota and no pause)"}`;
  return [
    ...shown.map((r) => `#${r.issue} on ${r.provider}: ${r.reasons.join("; ")}. Waiting: ${r.runs.length} suspended run(s), ${r.inbox} queued event(s)${r.stall ? `, stalled (${r.stall})` : ""}. ${r.delivering ? "Not movable now: a resume message of its suspended run may have been delivered." : would(r)}`),
    ...shownJobs.map((r) => `${r.key} on ${r.provider}: ${r.reasons.join("; ")}. Queued ${r.role}${r.pr ? ` for PR #${r.pr}` : ""}. ${would(r)}`),
    `Nothing changed. Add --yes to ${shown.length ? "re-pin" : "move"}.`,
  ].join("\n");
}

function handoffText(args, code) {
  const { issue, from, to, yes, json, job = null, pr = null, engine, by, fail } = args;
  const { n, prNum, none } = handoffSelection({ ...args, job, pr });
  try {
    // --issue covers the bindings of the issue and its queued jobs; --job and --pr only the queued jobs. With --issue, a
    // missing binding is no error while a queued job of the issue is stuck.
    const queuedRows = job || pr || issue ? queuedHandoffs(engine, { job, pr: prNum, issue: n }) : [];
    const viaBindings = (read) => {
      if (job || pr) return [];
      try { return read(); } catch (e) { if (issue && queuedRows.length && ["NO_BINDING", "NOT_STUCK"].includes(e.code)) return []; throw e; }
    };
    if (yes) {
      const res = [...viaBindings(() => handOffIssues(engine, { issue: n, from, to, by })), ...(queuedRows.length ? handOffQueued(engine, { job, pr: prNum, issue: n, to, by }) : [])];
      if (res.some((r) => r.error)) code.value = 1;
      if (json) return JSON.stringify(res);
      return res.length ? handoffMoved(res) : none;
    }
    const rows = viaBindings(() => pinnedHandoffs(engine, { issue: n, from }));
    // The same refusal as --yes: a --to nobody can take fails here too, with the same message.
    const first = rows[0] ?? queuedRows[0];
    if (to && first) pickHandoffTarget(engine, first, to);
    const target = (r) => {
      try { return pickHandoffTarget(engine, r, to).target; } catch (e) { if (e.code === "NO_TARGET") return null; throw e; }
    };
    const shown = rows.map((r) => ({ ...r, target: target(r) }));
    const shownJobs = queuedRows.map((r) => ({ ...r, target: target(r) }));
    if (json) return JSON.stringify([...shown, ...shownJobs]);
    return shown.length || shownJobs.length ? handoffListing({ shown, shownJobs }) : none;
  } catch (e) {
    if (HANDOFF_ERRORS.includes(e.code)) fail(e.message);
    throw e;
  }
}

const ACTION_ERRORS = new Set(["NO_RUN", "ENDED", "NOT_PENDING", "NOT_WAITING", "NOT_STUCK", "NO_TARGET", "INVALID_ANSWER", "INVALID_DRAFT"]);

async function executeRunAction({ sub, id, request, answer, by, option, flag, fail, engine, backend, entry }) {
  try {
    if (sub === "handoff") {
      const res = await handOffRun(engine, id, { to: option("--to") || null, by, backend });
      if (flag("--json")) return JSON.stringify(res);
      return `run ${id} handed off to ${res.to}${res.available ? "" : " (it has no quota yet either; the work waits there)"}`;
    }
    if (sub === "cancel") {
      const next = await cancelRun(engine, id, { by, backend });
      return `run ${id} cancelled${next.note?.includes("failed") ? ` (${next.note})` : ""}`;
    }
    if (!backend) fail(`run ${id} has no Paseo agent to answer`);
    const res = await answerPermission(engine, id, request, answer, { by, backend, entry, answers: parseAnswersOption(answer, option("--answers", "")), note: option("--note", null), draft: parseDraftOption(option("--draft", null)) });
    return formatPermissionAnswer(res, `run ${id}`);
  } catch (e) {
    if (ACTION_ERRORS.has(e.code)) fail(e.message);
    throw e;
  }
}

const FILING_ERRORS = new Set(["NOT_PENDING", "INVALID_ANSWER", "INVALID_DRAFT", "FILING_FAILED"]);
const SUPERVISOR_ERRORS = new Set(["NOT_PENDING", "INVALID_ANSWER"]);

async function answerHeldFiling({ engine, filingRun, request, answer, by, option, fail, label }) {
  try {
    const res = await answerPermission(engine, filingRun, request, answer, { by, note: option("--note", null), draft: parseDraftOption(option("--draft", null)) });
    return formatPermissionAnswer(res, label);
  } catch (e) {
    if (FILING_ERRORS.has(e.code)) fail(e.message);
    throw e;
  }
}

async function answerSupervisorAsk({ openBackend, backendOpts, engineOf, request, answer, by, option, fail }) {
  const engine = engineOf();
  const send = async (backend) => {
    try {
      const res = await answerSupervisorPermission(engine, request, answer, { by, backend, answers: parseAnswersOption(answer, option("--answers", "")), note: option("--note", null) });
      return formatPermissionAnswer(res, "the supervisor");
    } catch (e) {
      if (SUPERVISOR_ERRORS.has(e.code)) fail(e.message);
      throw e;
    }
  };
  if (Object.hasOwn(readSession(engine.dir)?.asyncCards ?? {}, request)) return send(null);
  return openBackend(backendOpts(), send);
}

// `engine cancel|permission|handoff <run>`: acts on the run's agent through the backend factory, which disposes the
// backend and closes the connection on every exit, a refusal through fail() included. Only `permission` requires a
// connection, so cancel and handoff go on without one. Returns the text to print.
function entryOptions(sub, option, answer, special) {
  if (sub !== "permission") return null;
  const fields = ["pattern", "decision", "role", "scope"].map((key) => [key, option(`--${key}`, null)]);
  const supplied = fields.filter(([, value]) => value != null);
  if (!supplied.length) return null;
  if (special || answer !== "always") throw Object.assign(new Error("entry flags require always on a worker permission"), { code: "INVALID_ANSWER" });
  return Object.fromEntries(supplied);
}

export async function runEngineActionCli({ sub, id, request, answer, dir, root, by, option, flag, fail, withBackend: openBackend = withBackend, connect = null, backendOf = null, loadConfig, store, filingGh = null }) {
  const engineOf = () => ({ dir, config: loadConfig(root), store, now: () => Date.now(), ...(filingGh ? { filingGh } : {}) });
  const backendOpts = (extra = {}) => ({ fail, connect, backendOf, ...extra });
  const supervisorAsk = sub === "permission" && (id === "supervisor" || id === "overseer");
  // A held filing is answered by the engine alone: no agent, and its run (or the supervisor session) may be gone.
  const filingRun = supervisorAsk ? "supervisor" : id;
  const filing = sub === "permission" && readFiling(stateOf(dir), filingRun, request);
  const entry = entryOptions(sub, option, answer, filing || supervisorAsk);
  if (filing) {
    return answerHeldFiling({ engine: engineOf(), filingRun, request, answer, by, option, fail, label: supervisorAsk ? "the supervisor" : `run ${id}` });
  }
  if (supervisorAsk) return answerSupervisorAsk({ openBackend, backendOpts, engineOf, request, answer, by, option, fail });
  const r = sub === "permission" ? resolvePermissionTarget(dir, id, request) : readRun(dir, id);
  if (!r) fail(`no run ${id}`);
  const kind = r.backend?.kind ?? null;
  const wantsBackend = Boolean(kind && isBackendKind(kind) && r.backend.agentId);
  return openBackend(backendOpts({
    kind: wantsBackend ? kind : DEFAULT_BACKEND_KIND,
    enabled: wantsBackend,
    optional: sub !== "permission",
  }), (backend) => executeRunAction({ sub, id, request, answer, by, option, flag, fail, engine: engineOf(), backend, entry }));
}

export { ACTIVE_STATES };
