// Recovery state is separate from a worker's report: infrastructure must never publish a verdict or Blocked label.
import { createHash } from "node:crypto";
import { shortSha } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { parseTarget } from "../providers.mjs";
import { BYPASS_MODES, providerFor } from "../providers/index.mjs";
import { admit, gatherAdmitContext, providerDropped, runtimeGates } from "./admit.mjs";
import { runTitle, stateFromAgent, withPr } from "./backend.mjs";
import { heldRun, turnKey } from "./delivery.mjs";
import { requeueStoppedRuns, stoppedSnapshot } from "./control.mjs";
import { pendingAsks } from "./permissions.mjs";
import { providerFetchedAt, readUsage, readUsageHistory, usageAvailable, usageProviderStatus } from "./quota.mjs";
import { hasHandle, isActive, listRuns, ownsTarget, QUOTA_RESUME_GONE, transition, updateRun } from "./runs.mjs";
import { readBinding, recordSessionGuidance, recordSessionKitVersion, requeueTurn, stallKey, unstallBinding } from "./implementers.mjs";
import { clearStall, readStalls } from "./stalls.mjs";
import { retargetReviewer, reviewerHeadOf } from "./reviews.mjs";
import { readQueue, samePath } from "./store.mjs";
import { engineState, stateOf } from "./state/index.mjs";
import { cancelByEngine, isExternal, stopForCancel } from "./stop.mjs";
import { defaultGit, externalUnusable } from "./worktrees.mjs";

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
  /^(?:⚠\s*)?(?:Individual|Third-party) quota reached\. Please (?:switch to Gemini models or )?upgrade your subscription to increase your limits\./i,
  /^(?:⚠\s*)?You(?:'|’)ve hit your (?:\d+[- ]hour |session |weekly |monthly |daily |opus |sonnet )?(?:quota|limit|usage limit)\b/i,
  /^(?:⚠\s*)?(?:You have reached your|Usage limit reached|Spend limit reached|You(?:'|’)ve reached your usage limit)\b/i,
  /^(?:⚠\s*)?(?:额度已用尽|Quota exceeded|Insufficient quota|Billing hard limit reached)\b/i,
];
// The generic openings (`Quota exceeded`, `You have reached your`) are ordinary prose as a last line of a long turn: only these two count there.
const SPECIFIC_BANNERS = ASSISTANT_QUOTA_BANNERS.slice(0, 2);
const MINUTE = 60_000;
const MAX_RESET_MS = 24 * 60 * MINUTE;
const FILE = "quota-rejections";
const CLOCK_RESET = /\bresets?\s+(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?\s*\(([A-Za-z][\w+-]*(?:\/[\w+-]+)*)\)/i;

// The offset of `zone` from UTC at instant `ts`, in ms (wall clock minus UTC). Throws a RangeError for an unknown zone.
function zoneOffset(zone, ts) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })
    .formatToParts(ts).map((p) => [p.type, +p.value]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(ts / 1_000) * 1_000;
}

// The instant of a Claude banner's `resets 2:30pm (Asia/Singapore)`: the instant with that wall-clock time in that zone
// that is nearest to `from`, the time the engine saw the banner (a provider window is shorter than 12 hours). NaN when
// that time is not after `from` (the engine saw the banner late: the reset is past), the text has no such form, the
// time is not a clock time or the zone is unknown.
function clockReset(text, from) {
  const m = CLOCK_RESET.exec(String(text ?? ""));
  if (!m || !Number.isFinite(from)) return NaN;
  const hour12 = +m[1];
  const minute = +(m[2] ?? 0);
  if (hour12 < 1 || hour12 > 12 || minute > 59) return NaN;
  const hour = (hour12 % 12) + (m[3].toLowerCase() === "p" ? 12 : 0);
  try {
    // The zone's calendar date at `from`, then the day before, that date and the next one at the banner's time, converted
    // back to UTC. The second offset read corrects the first across a daylight saving change.
    const local = new Date(from + zoneOffset(m[4], from));
    const nearest = [-1, 0, 1].map((day) => {
      const wall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + day, hour, minute);
      return wall - zoneOffset(m[4], wall - zoneOffset(m[4], wall));
    }).sort((a, b) => Math.abs(a - from) - Math.abs(b - from))[0];
    return nearest > from ? nearest : NaN;
  } catch (e) {
    ignore(`unknown time zone ${m[4]} in a quota banner: no reset time`, e);
  }
  return NaN;
}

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
  const quota = providerFor(provider)?.quota;
  const agy = quota ? quota.banner.exec(diagnostic) : null;
  if (!structuredQuota && !agy && !EXPLICIT_QUOTA.some((pattern) => pattern.test(diagnostic))) return null;
  const pool = (agy && quota.pool(agy[0])) || target || provider;
  const duration = (+agy?.[1] || 0) * 60 * MINUTE + (+agy?.[2] || 0) * MINUTE + (+agy?.[3] || 0) * 1_000;
  const observed = typeof at === "number" ? at : Date.parse(at);
  const bannerReset = duration && duration <= MAX_RESET_MS && Number.isFinite(observed) ? observed + duration : 0;
  const structuredResetMs = Number(data?.quota?.resetsAtMs ?? signal?.quota?.resetsAtMs);
  const embeddedResetMs = Number(/"resetsAtMs"\s*:\s*(\d{12,})/.exec(diagnostic)?.[1]);
  const isoResetMatch = /\bresets?\s+at\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i.exec(diagnostic);
  const isoResetMs = isoResetMatch ? Date.parse(isoResetMatch[1]) : NaN;
  const clockResetMs = clockReset(diagnostic, Number.isFinite(observed) ? observed : now);
  const explicitReset = [structuredResetMs, embeddedResetMs, isoResetMs, clockResetMs].find((ts) => Number.isFinite(ts) && ts > now && ts - now <= MAX_RESET_MS) ?? 0;
  const reset = bannerReset || explicitReset;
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
  // A provider prints its banner as the whole short message or the end of the turn: it starts the final paragraph or is the final line.
  const lastPara = stripped.split(/\n{2,}/).at(-1)?.trim() ?? "";
  const lastLine = stripped.split("\n").at(-1)?.trim() ?? "";
  const candidate = [[stripped, ASSISTANT_QUOTA_BANNERS], [lastPara, ASSISTANT_QUOTA_BANNERS], [lastLine, SPECIFIC_BANNERS]]
    .find(([c, patterns]) => c && c.length <= 600 && patterns.some((pattern) => pattern.test(c)))?.[0];
  if (!candidate) return null;
  if (/^(?:diff --git|@@\s|\+\+\+\s|---\s|(?:const|let|var|function|import|export|class)\s|(?:assert|expect|test|it)\()/m.test(candidate)) return null;
  return quotaRejection(target, candidate, turn.at ?? now, now, run?.quotaRecoveries ?? 0);
}

// `where` is the engine's state object, or the state directory (callers outside the state interface still pass it).
export function recordQuotaRejection(where, rejection, now) {
  const state = stateOf(where);
  state.doc(FILE).update((cur) => {
    const rejections = cur ?? {};
    const current = rejections[rejection.pool];
    const currentObservedAt = current?.observedAt ? Date.parse(current.observedAt) : NaN;
    const newerObservation = Number.isFinite(currentObservedAt) && now > currentObservedAt;
    if (current && current.retryAt >= rejection.retryAt && !newerObservation) return undefined;
    const retryAt = current ? Math.max(current.retryAt, rejection.retryAt) : rejection.retryAt;
    state.events.append({ kind: "quota.rejected", pool: rejection.pool, retryAt: new Date(retryAt).toISOString() }, now);
    return {
      ...rejections,
      [rejection.pool]: {
        retryAt,
        observedAt: new Date(now).toISOString(),
        resetsAt: rejection.resetsAt ?? current?.resetsAt ?? null,
        detail: rejection.detail ?? current?.detail ?? null,
        failures: Math.max(rejection.failures ?? 1, (current?.failures ?? 0) + (newerObservation ? 1 : 0)),
      },
    };
  });
}

export function clearQuotaRejection(where, pool, now = Date.now()) {
  if (!pool) return false;
  const state = stateOf(where);
  let cleared = false;
  state.doc(FILE).update((cur) => {
    if (!cur?.[pool]) return undefined;
    const { [pool]: _gone, ...rest } = cur;
    state.events.append({ kind: "quota.cleared", pool }, now);
    cleared = true;
    return rest;
  });
  return cleared;
}

// The quota recovery probe: one resumed run per provider proves the quota is usable before the rest go. A probe that
// never ends would otherwise hold its provider for ever, so its claim expires and the next run may probe.
export const PROBE_TIMEOUT_MINUTES = 20;

export function expireQuotaProbes(engine, now = engine.now()) {
  const timeout = engine.probeTimeoutMs ?? PROBE_TIMEOUT_MINUTES * 60_000;
  const out = [];
  for (const run of listRuns(engineState(engine))) {
    if (!run.quotaProbe || (!isActive(run) && run.state !== "ended")) continue;
    const since = Date.parse(run.times?.started ?? run.delivery?.dispatchedAt ?? run.times?.updated ?? "");
    if (!Number.isFinite(since) || now - since < timeout) continue;
    updateRun(engineState(engine), run.run, { quotaProbe: null }, now);
    engineState(engine).events.append({ kind: "run.quota_probe_expired", run: run.run, pool: run.quotaProbe }, now);
    out.push({ run: run.run, pool: run.quotaProbe });
  }
  return out;
}

// A probe passes at its first new assistant reply that is not a quota banner, while its turn still runs: the provider
// answers again, so the pool's rejection and the probe claim go, and the other runs of the pool may resume in this tick
// (the step runs before `resume`). A turn from before the resume (the failed one) proves nothing. A probe that ends on
// a banner later is suspended again by collect(), which records the rejection again.
export async function settleQuotaProbes(engine, now = engine.now()) {
  if (engine.dryRun) return [];
  const out = [];
  // A running probe is always indexed: no day folder is read.
  for (const r of engineState(engine).runs.indexed()) {
    if (!r.quotaProbe || !["running", "waiting"].includes(r.state) || !hasHandle(r.backend)) continue;
    const backend = engine.backends?.[r.backend.kind];
    if (typeof backend?.lastTurn !== "function") continue;
    let by = null;
    try {
      by = await probePassed(backend, r, now);
      if (!by) continue;
    } catch (e) {
      ignore("the probe's turn or agent cannot be read: the probe keeps its claim", e);
      continue;
    }
    clearQuotaRejection(engineState(engine), r.quotaProbe, now);
    updateRun(engineState(engine), r.run, { quotaProbe: null }, now);
    engineState(engine).events.append({ kind: "run.quota_probe_passed", run: r.run, pool: r.quotaProbe, ...(by === "permission" ? { by } : {}) }, now);
    out.push({ run: r.run, pool: r.quotaProbe });
  }
  return out;
}

// Whether a running probe passed: its last turn is a new reply with no banner, and its agent still runs a turn with no
// failure of that turn. The text alone is not enough: the turn may have ended since reconcile read the agent, with a
// structured quota failure and no banner text. collect decides an ended turn. A failure of an older turn (the wall before
// the resume) can stay on the agent until a turn completes, so only a failure of the turn read here counts.
// Returns "reply", "permission" or null. A permission the probe asked for after its resume also proves it: the model ran
// and called a tool, so the quota answers. Without this the ask waits for the supervisor while the supervisor waits for
// the probe. Nothing is approved here: the ask stays pending for the normal permission route.
async function probePassed(backend, r, now) {
  const turn = await backend.lastTurn(r.backend);
  const dispatched = r.delivery?.dispatchedAt;
  // The last turn can still be the wall turn from before the resume: the resumed turn has only a tool call so far.
  const stale = !turn || turnKey(turn) === r.delivery?.previousTurn || Boolean(dispatched && turn.at && Date.parse(turn.at) < Date.parse(dispatched));
  if (turn?.text && !stale) {
    if (assistantQuotaRejection(r.provider, turn, r, now)) return null;
    return await agentRunsTurn(backend, r, turn) ? "reply" : null;
  }
  if (!askedAfterResume(r, dispatched)) return null;
  return await agentRunsTurn(backend, r, stale ? null : turn) ? "permission" : null;
}

// The agent still runs or waits, with no failure of the turn read here. A failure of an older turn does not count.
async function agentRunsTurn(backend, r, turn) {
  const agent = await backend.status(r.backend);
  const failedHere = Boolean(turn?.id) && agent?.lastFailure?.turnId === turn.id;
  return ["running", "waiting"].includes(stateFromAgent(agent)) && !failedHere;
}

function askedAfterResume(r, dispatched) {
  const from = Date.parse(dispatched ?? "");
  return Object.entries(r.permissions ?? {}).some(([id, v]) => {
    if (v !== "pending") return false;
    const at = Date.parse(r.asks?.[id]?.at ?? "");
    return Number.isFinite(at) && (!Number.isFinite(from) || at >= from);
  });
}

export function recoveryProviderStatus(engine, now = engine.now?.() ?? Date.now(), { extraRuns = [], blocked } = {}) {
  const st = engineState(engine);
  const usageData = readUsage(st);
  let cachedRuns = null;
  let cachedHistory = null;
  const usage = engine.providerStatus ?? usageProviderStatus(engine.config, usageData, now, {
    runs: () => (cachedRuns ??= extraRuns.length ? [...listRuns(st), ...extraRuns] : listRuns(st)),
    history: () => (cachedHistory ??= readUsageHistory(st)),
    blocked,
  });
  const rejections = st.doc(FILE).get({});
  // Active, ended-with-probe and suspended runs are all indexed: no archive or day folder is read.
  const probes = st.runs.indexed().filter((run) =>
    ((isActive(run) || run.state === "ended") && run.quotaProbe) ||
    (run.state === "suspended" && run.suspension?.intent),
  );
  return (target, opts) => {
    const provider = parseTarget(target).provider;
    const pooled = providerFor(provider)?.quota?.pooled;
    const names = pooled && target === provider
      ? Object.keys(rejections).filter((name) => parseTarget(name).provider === provider)
      : [target, ...(pooled ? [provider] : [])];
    const poolEntry = [...new Set(names)].map((name) => ({ name, entry: rejections[name] })).filter((x) => x.entry?.retryAt > now).sort((a, b) => a.entry.retryAt - b.entry.retryAt)[0] ?? null;
    if (poolEntry?.entry?.retryAt > now) {
      // Fresh means the target provider's own usage observation (`fetchedAt`) is strictly newer than the rejection's
      // `observedAt`. Never fall back to `usageData.at` (the tick write time), or a stale cached report written on a
      // later tick would clear the rejection early and loop.
      const fetchedAtMs = Date.parse(providerFetchedAt(usageData, poolEntry.name) ?? "");
      const observedAtMs = Date.parse(poolEntry.entry.observedAt ?? "");
      const freshUsage = Number.isFinite(fetchedAtMs) && Number.isFinite(observedAtMs) && fetchedAtMs > observedAtMs;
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
    if (probe) {
      // `usage` is "below" only when a measured window is under the threshold and the reading is newer than the probe's
      // start (a reading from before the rejection proves nothing). A guard that is off, an unknown usage and "no
      // windows" stay "unknown". The read has no side effect (startWork: false).
      const u = usage(target, { startWork: false });
      const probeSince = Date.parse(probe.delivery?.dispatchedAt ?? probe.suspension?.intent?.at ?? "");
      const fetchedAt = Date.parse(providerFetchedAt(usageData, target) ?? "");
      const fresh = Number.isFinite(probeSince) && Number.isFinite(fetchedAt) && fetchedAt > probeSince;
      const below = fresh && Boolean(u?.available) && !["usage unknown", "guard off", "no windows"].includes(u.detail);
      return {
        available: false,
        hard: true,
        detail: "waiting for the quota recovery probe",
        kind: "probe",
        probe: {
          provider: target,
          run: probe.run,
          issue: probe.ref?.issue ?? probe.ref?.pr ?? null,
          role: probe.role ?? null,
          awaiting: pendingAsks([probe]).length ? "permission" : null,
          usage: below ? "below" : "unknown",
        },
      };
    }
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

export function doctorRetryJob(engine, r, res, skillsDrift = engine.skillsDrift?.() ?? [], jobs = null) {
  if (res?.subscribe || r.role !== "verifier") return null;
  if (!/\bapm-flow doctor\b.*\bfailed\b|\bdoctor --offline\b.*\bfailed\b/i.test(String(res.summary || ""))) return null;
  if (/^(quota|doctor)-retry:/.test(String(r.startedBy?.cause || ""))) return null;
  if (!skillsDrift.length && !engine.offlineDoctorOk?.()) return null;
  const job = { role: r.role, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, phase: r.phase, attempt: (r.attempt ?? 1) + 1, cause: `doctor-retry:${r.run}` };
  if (jobs) jobs.push(job);
  return job;
}

// The SDK reload response is another agent snapshot. Require the same persisted provider conversation whenever
// the backend exposed its identity, even if Paseo retained the same outer agent id.
export async function readyToSend(backend, handle, view, expectedSession = null) {
  const current = view.status === "error" && backend.reload ? await backend.reload(handle) : view;
  // A provider quota rejection can leave the agent marked `error` even though its conversation is intact.
  // Preserve Resume as a user-authorized attempt; only a missing/replaced/archived session proves it is unusable.
  // `closed` is Paseo's resting state for an agent that is not running: a message wakes it with its conversation.
  if (!current || current.archived ||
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
  const all = listRuns(engineState(engine));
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
    const queued = readQueue(engineState(engine)).some((q) => q.job?.role === r.role && (r.ref?.issue ? q.job?.issue === r.ref.issue : q.job?.pr === r.ref?.pr));
    if (queued) continue;
    const open = r.ref?.pr ? snap.prs?.some((p) => p.number === r.ref.pr) : r.ref?.issue ? snap.issues?.some((i) => i.number === r.ref.issue) : true;
    if (!open) continue;
    const backend = engine.backends?.[r.backend?.kind];
    if (!backend) continue;
    let quota = quotaRejection(r.provider, r.delivery?.backendFailure, r.delivery?.idleObservedAt ?? r.times?.ended, now, r.quotaRecoveries) ??
      quotaRejection(r.provider, r.delivery?.backendError, r.delivery?.idleObservedAt ?? r.times?.ended, now, r.quotaRecoveries) ??
      strictQuotaRejection(r.provider, r.result?.failure, r.times?.ended, now, r.quotaRecoveries) ??
      // A published quota-failed report carries the provider banner as its one-line summary, not as a failure field.
      strictQuotaRejection(r.provider, r.result?.summary, r.times?.ended, now, r.quotaRecoveries);
    let turn = null;
    if (!quota && typeof backend.lastTurn === "function") {
      try {
        turn = await backend.lastTurn(r.backend);
        quota = assistantQuotaRejection(r.provider, turn, r, now);
      } catch (e) {
        ignore("the last turn cannot be read: no quota rejection is found for this run", e);
      }
    }
    // The probe is the expensive part (a timeline read, sometimes a status): at most two looks per historical run.
    const checked = () => updateRun(engineState(engine), r.run, { quotaChecks: (r.quotaChecks ?? 0) + 1 }, now);
    if (!quota) {
      checked();
      continue;
    }
    // A quota-failed report that already reached reported/published is terminal, so it cannot be suspended: cancel
    // it and requeue the work as a continuation, instead of only fixing its Blocked label.
    if (r.state === "reported" || r.state === "published") {
      transition(engine.dir, r.run, "cancelled", { note: `cancelled: quota-failed report on ${quota.pool} (reconciled); work requeued` }, now);
      requeueStoppedRuns(engine.dir, [stoppedSnapshot(r)], { state: engine.state, by: "engine", now });
      liftRunStalls(engine.state, r, now);
      engineState(engine).events.append({ kind: "run.quota_reconciled", run: r.run, pool: quota.pool, requeued: true }, now);
      out.push({ run: r.run, pool: quota.pool });
      continue;
    }
    let agent = null;
    try {
      agent = await backend.status(r.backend);
    } catch (e) {
      ignore("the agent's status cannot be read: treated as gone, the check is counted", e);
    }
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
    transition(engineState(engine), r.run, "suspended", {
      note: `queued: quota on ${quota.pool} (reconciled)`,
      quotaReconciledAt: atIso,
      providerSessionKey: r.providerSessionKey ?? agent.sessionKey ?? null,
      suspension: { ...quota, failedTurn: turn?.id ?? turn?.at ?? null, intent: null },
    }, now);
    liftRunStalls(engine.state, r, now);
    engineState(engine).events.append({ kind: "run.quota_reconciled", run: r.run, pool: quota.pool }, now);
    out.push({ run: r.run, pool: quota.pool });
  }
  return out;
}

export function queueReasonOf(run) {
  if (run?.state !== "suspended" || !run?.suspension) return null;
  const s = run.suspension;
  if (s.staleCredentials) {
    return {
      substate: "queued: stale credentials",
      kind: "stale-credentials",
      pool: s.pool,
      provider: run.provider ?? null,
      observedAt: s.observedAt ?? run.times?.updated ?? null,
      retryAt: null,
      resetsAt: null,
      failures: s.failures ?? 1,
      detail: `usage shows ${s.pool} available, but the turn failed with a quota error: the agent's credentials may be stale`,
    };
  }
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

// A run that turns out to have been a quota rejection waits in place again: the stall its end recorded is lifted.
function liftRunStalls(state, r, now) {
  for (const st of readStalls(state).filter((x) => x.run === r.run)) clearStall(state, st.key, now, "a quota wait, not a failure");
}

// Quota is a wait in place (docs/architecture-v3 section 9): the run is suspended and resumes by itself once the pool
// has quota again, however long that takes. Only the maintainer moves it elsewhere (control.mjs handOffRun).
export function suspendRun(engine, run, rejection, turn) {
  const now = engine.now();
  // `since` is when the run began waiting: a failed resume probe (the run was resumed, its turn ended on quota again:
  // `quotaProbe` and `quotaSince` are still set) suspends it again, which must not restart the clock of the maintainer's
  // hand-off card (quota-waits.mjs). A probe that succeeds clears `quotaProbe`.
  const waiting = run.state === "suspended" ? run.suspension?.since ?? run.suspension?.observedAt : run.quotaProbe ? run.quotaSince : null;
  const since = waiting ?? new Date(now).toISOString();
  // A maintainer's `wait` answer on a stale card (`staleWaived` = that wait episode's `since`) takes the error as a real wall
  // for the rest of the episode.
  const stale = run.staleWaived && run.staleWaived === since ? null : staleCredentialsOf(engine, run, rejection, now);
  // A stale suspension holds the pool only for a short backoff (it grows with repeated failures): the reset in the error may
  // belong to an old account, but an error that usage windows do not measure must not let admission start run after run.
  recordQuotaRejection(engine.dir, stale ? { ...rejection, retryAt: now + Math.min(30, 2 ** Math.min(rejection.failures - 1, 5)) * 60_000, resetsAt: null } : rejection, now);
  const suspension = { ...rejection, observedAt: new Date(now).toISOString(), since, failedTurn: turn?.id ?? turn?.at ?? null, intent: null, ...(stale ? { staleCredentials: stale } : {}) };
  const queueReason = queueReasonOf({ state: "suspended", provider: run.provider, times: run.times, suspension });
  const next = transition(engineState(engine), run.run, "suspended", { note: stale ? "queued: stale credentials" : `queued: quota on ${rejection.pool}`, suspension, queueReason }, now);
  engineState(engine).events.append({ kind: stale ? "run.stale_credentials" : "run.suspended", run: run.run, pool: rejection.pool, ...(stale ? stale : {}) }, now);
  return next;
}

// A usage read counts as "fresh" for the stale-credentials test when it is at most this old at the failure. The value is a
// chosen limit, not a measured one: a read older than a few ticks cannot tell a stale account from a pool that filled up
// during a long turn.
export const STALE_CREDENTIALS_WINDOW_MS = 10 * 60_000;

// { usageFetchedAt } when a quota failure contradicts a fresh usage read that shows the pool available: the agent's
// credentials are then the old account's, and the reset the error reports is not this account's. Null otherwise.
// The provider's own `fetchedAt` is the read time (never `usage.at`, the tick write time).
function staleCredentialsOf(engine, run, rejection, now) {
  const usage = readUsage(engineState(engine));
  const target = rejection.pool ?? run.provider;
  const fetchedAt = Date.parse(providerFetchedAt(usage, target) ?? "");
  if (!Number.isFinite(fetchedAt) || fetchedAt > now || now - fetchedAt > STALE_CREDENTIALS_WINDOW_MS) return null;
  if (!usageAvailable(engine.config, usage, target, now)) return null;
  return { usageFetchedAt: new Date(fetchedAt).toISOString() };
}

// A suspended implementer turn whose session cannot resume goes back to the issue's inbox: the next turn takes the
// recovery order (a replacement on the same model), with no decision (section 5).
// `countRecovery: false`: the provider is gone, the session is not (the recoveries budget stays).
function handBack(engine, run, reason, now, opts = {}) {
  transition(engine.dir, run.run, "cancelled", { note: `quota resume: ${reason} The turn goes back to the issue's implementer inbox.`, routed: { at: new Date(now).toISOString(), next: "retry", by: "engine" } }, now);
  requeueTurn(engine.state, run, reason, now, opts);
  return { run: run.run, to: "cancelled", requeued: true };
}

// Another role's suspended run whose session cannot resume is lost. `lostCause` marks a loss at quota resume because the
// agent or backend is gone (QUOTA_RESUME_GONE): routing starts one fresh run of the role for it (quotaRetryJob, and the
// reviewer slot rule in reviews.mjs). A loss with no mark stalls at once (tick.mjs route).
function lose(engine, run, reason, now, lostCause = null) {
  transition(engineState(engine), run.run, "lost", { note: `quota resume: ${reason}`, ...(lostCause ? { lostCause } : {}) }, now);
  return { run: run.run, to: "lost" };
}

// A planner or verifier run lost at quota resume because its agent or backend is gone gets one fresh run of the same role
// on the same target, with no stall. The fresh run carries the `quota-retry:` cause: lost again, it stalls as usual.
// Returns the job (pushed to `jobs`), or null when the run does not qualify.
export function quotaRetryJob(engine, r, jobs = null) {
  if (r.state !== "lost" || r.lostCause !== QUOTA_RESUME_GONE || !["planner", "verifier"].includes(r.role)) return null;
  if (/^(quota|doctor)-retry:/.test(String(r.startedBy?.cause || ""))) return null; // an automatic retry is never retried again
  const job = { role: r.role, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, phase: r.phase, attempt: (r.attempt ?? 1) + 1, cause: `quota-retry:${r.run}` };
  if (jobs) jobs.push(job);
  engineState(engine).events.append({ kind: "run.quota-retry", run: r.run, role: r.role, issue: job.issue, pr: job.pr, reason: r.note ?? null, cause: job.cause }, engine.now());
  return job;
}

// Resume with the same backend handle once the pool has quota. A persisted id lets the backend deduplicate a resend
// after a lost response. The run waits on its own provider and model (while the profile uses it or a drain entry names it: admit.mjs providerEnabled); its
// permission mode is switched when the policy changed (never to a bypass mode); a session that is gone hands an
// implementer's turn back to its inbox, and loses another role's run.
// Whether the resume message of a suspended run arrived: "none" (no message was sent, or the backend says it was not),
// "delivered" (the backend confirms it) or "unknown" (no probe, a failed probe, an answer that says neither). Only
// "none" lets the run go; "unknown" waits.
export async function deliveryOf(engine, run) {
  const intent = run.suspension?.intent;
  if (!intent || !hasHandle(run.backend)) return "none";
  const backend = engine.backends?.[run.backend?.kind];
  if (!backend?.hasMessage) return "unknown";
  try {
    const seen = await backend.hasMessage(run.backend, intent.id);
    return seen === false ? "none" : seen === true ? "delivered" : "unknown";
  } catch (e) {
    ignore("the delivery probe failed: the message counts as maybe delivered", e);
    return "unknown";
  }
}

// The delivery of a run that leaves its quota wait. The backend error of the turn that suspended it is not the new turn's:
// it goes, and its text stays as `staleError`, so a backend that still shows it with no turn id (tick.mjs endedDelivery)
// does not suspend the run again. A continued turn suspended at its send has no delivery yet: its session keeps the
// agent's error from before the dispatch (dispatchContinuation).
function resumedDelivery(delivery, session) {
  const { backendError, backendFailure, ...rest } = delivery ?? {};
  return { ...rest, staleError: backendError ?? backendFailure?.error ?? rest.staleError ?? session?.staleError ?? null };
}

// The run is running again after its resume message was sent (or is confirmed to have arrived).
function resumedRun(engine, run, hold, intent, now) {
  transition(engineState(engine), run.run, "running", {
    note: null, suspension: null, queueReason: null, quotaRecoveries: hold.failures, quotaProbe: hold.pool, quotaSince: hold.since ?? hold.observedAt ?? null,
    delivery: { ...resumedDelivery(run.delivery, run.session), previousTurn: hold.failedTurn, dispatchedAt: intent.at, idleObservedAt: null },
    times: { started: new Date(now).toISOString(), ended: null },
  }, now);
  engineState(engine).events.append({ kind: "run.resumed", run: run.run, pool: hold.pool, messageId: intent.id }, now);
  return { run: run.run, to: "running" };
}

// Why a suspended run must give way to the next owner of its target instead of waiting for its quota, or null: its
// provider is gone from the active profile with no drain entry, or (an implementer) the issue's binding is pinned to
// another provider target (an issue moved while the run was detached; `moved`: the move already put its events in the
// inbox). No pause or unreadable runtime.json lets one go. Returns { why, moved } or null.
function giveWayReason(engine, run, gates) {
  if (gates.paused.all) return null;
  if (providerDropped(engine.config, { draining: gates.draining }, run.provider)) {
    return { why: `its provider ${parseTarget(run.provider).provider} is not in the active profile and no drain entry names it (run ${run.run})`, moved: false };
  }
  const b = run.role === "implementer" && run.ref?.issue ? readBinding(engine.state, run.ref.issue) : null;
  if (b?.provider && run.provider && b.provider !== run.provider) return { why: `issue #${run.ref.issue} is pinned to ${b.provider}, not ${run.provider} (run ${run.run})`, moved: true };
  return null;
}

// The three cases of a suspended run, in the order resumeSuspended meets them. Each step returns true when it handled the
// run (its outcome, if any, is already in `out`), false for "not my case". Everything else waits or resumes.
//
// A quota-suspended verifier or reviewer targeting an obsolete or unverifiable PR head is superseded as soon as a fresh
// snapshot confirms the open PR's current head, even while quota is still unavailable. Never cancel on a missing
// snapshot (a one-tick GitHub hiccup) or a missing PR (closed-PR cleanup is owned by stopClosedWork).
async function supersededStep({ engine, snap, run, hold, now, out }) {
  if (!(run.role === "verifier" || run.role === "reviewer") || !snap || !run.ref?.pr) return false;
  const pr = snap.prs?.find((item) => item.number === run.ref.pr);
  const targetHead = run.role === "reviewer" ? reviewerHeadOf(run) : (run.targetHead ?? null);
  if (!pr?.headRefOid || (targetHead && pr.headRefOid === targetHead)) return false;
  const backend = engine.backends?.[run.backend?.kind];
  const headDesc = targetHead
    ? `obsolete head ${shortSha(targetHead, 12)} (current head ${shortSha(pr.headRefOid, 12)})`
    : `unverifiable target head (current head ${shortSha(pr.headRefOid, 12)})`;
  const reason = `quota-suspended ${run.role} superseded: ${headDesc} (quota pool ${hold.pool})`;
  const note = `stopped by the engine: ${reason}`;
  const stopped = backend && hasHandle(run.backend) ? await stopForCancel(backend, run.backend, run, note) : { note };
  cancelByEngine(engine, run, { reason, note: stopped.note, event: { targetHead: targetHead ?? null, currentHead: pr.headRefOid, pool: hold.pool }, now });
  if (run.role === "reviewer") retargetReviewer(engine.state, pr.number, run, pr.headRefOid);
  out.push({ run: run.run, to: "cancelled", superseded: true });
  return true;
}

// A run whose provider is gone, or whose issue moved on, gives way even while its quota is exhausted: waiting would keep
// the target for a provider that cannot run it. A resume message that may have arrived keeps the run.
async function giveWayStep({ engine, run, hold, impl, now, out }, gates) {
  const give = giveWayReason(engine, run, gates);
  if (!give) return false;
  const delivery = await deliveryOf(engine, run);
  if (delivery === "delivered") {
    // The agent has the message and works: it is running again, so its turn is collected like any other.
    out.push(resumedRun(engine, run, hold, hold.intent, now));
    return true;
  }
  if (delivery !== "none") return false;
  const way = give.why;
  const b = impl ? readBinding(engine.state, run.ref.issue) : null;
  if (!impl) {
    const backend = engine.backends?.[run.backend?.kind];
    const gaveWay = `gave way: ${way}`;
    const stopped = backend && hasHandle(run.backend) ? await stopForCancel(backend, run.backend, run, gaveWay) : { note: gaveWay };
    out.push(lose(engine, run, stopped.note, now));
  } else if (!give.moved || b?.turn?.run === run.run || !b) {
    // A dropped provider hands the turn back also when this run is no longer the binding's current turn (an ended
    // turn revived as suspended): nothing else would put its work in the inbox.
    out.push(handBack(engine, run, `gave way: ${way}.`, now, { countRecovery: false }));
    // The revival lifted this binding's stall record: a binding stall left behind would never be dispatched.
    if (b?.stall && !readStalls(engine.state).some((x) => x.key === stallKey(run.ref.issue))) unstallBinding(engine.state, run.ref.issue, "engine", now, { keepCounts: true });
  } else {
    transition(engine.dir, run.run, "cancelled", { note: `quota resume: gave way: ${way}`, routed: { at: new Date(now).toISOString(), next: "none", by: "engine" } }, now);
    out.push({ run: run.run, to: "cancelled", gaveWay: true });
  }
  engineState(engine).events.append({ kind: "run.gave-way", run: run.run, role: run.role, reason: way }, now);
  return true;
}

// Resumes the run when its pool has quota and its agent can take the message; any other case leaves it suspended (or
// gives it up) and returns.
async function resumeStep(step, resumeCreate, { rateLimited, skillsDrift }) {
  const { engine, snap, run, hold, giveUp, now } = step;
  const providerStatus = recoveryProviderStatus(engine, now);
  if (!providerStatus(hold.pool, { startWork: false, admission: true, resumeRun: run.run }).available) return;
  const backend = engine.backends?.[run.backend?.kind];
  if (!backend) return giveUp("The original backend is unavailable.", QUOTA_RESUME_GONE);
  const decision = admitResume(step, providerStatus, skillsDrift);
  if (!decision.ok) return;
  if (!hasHandle(run.backend)) return createStep(step, backend, resumeCreate, { rateLimited });
  const agent = await backend.status(run.backend);
  if (!agent || agent.archived || agent.status === "closed") return giveUp("The original agent is no longer available.", QUOTA_RESUME_GONE);
  if (!await sessionModeMatches(backend, run, agent) && !await alignMode(engine, backend, run)) return giveUp("The original agent's permission mode could not be switched.");
  const continuation = run.session?.job && engine.launcher ? run.session : null;
  const intent = hold.intent ?? { id: continuation?.messageId ?? messageId(run.run, `quota:${hold.failures}`), at: new Date(now).toISOString() };
  if (!targetPrKnown(snap, run)) return;
  if (!await intentReady(step, backend, agent, intent)) return;
  await sendResume(step, backend, { decision, continuation, intent });
}

// The admission decision for the run's own continuation job: the run's pool is not asked again for its own provider.
function admitResume({ engine, snap, run, now }, providerStatus, skillsDrift) {
  const job = { ...run.ref, role: run.role, phase: run.phase, provider: run.provider, model: run.model, effort: run.thinking, continuation: true, resumeRun: run.run, pinned: true };
  const ctx = gatherAdmitContext(engine.config, engine.dir, { state: engine.state,
    store: engine.store, job, now,
    issue: snap?.issues.find((i) => i.number === job.issue),
    openIssues: snap ? new Set(snap.issues.map((i) => i.number)) : undefined,
    providerStatus: (target, opts) => parseTarget(target).provider === parseTarget(run.provider).provider
      ? { available: true }
      : providerStatus(target, { ...opts, startWork: false, resumeRun: run.run }),
    skillsDrift,
  });
  return admit(job, ctx);
}

// A verifier or reviewer resumes only while the snapshot shows its PR with a head. A failed snapshot is a one-tick
// GitHub hiccup, not a moved PR: wait for the next tick.
function targetPrKnown(snap, run) {
  if (run.role !== "verifier" && run.role !== "reviewer") return true;
  const pr = snap?.prs?.find((item) => item.number === run.ref?.pr);
  return Boolean(pr?.headRefOid);
}

// Whether the resume message may go out now: the agent takes it (a first send records the intent), or the provider
// conversation changed since the suspension (the run is given up). False: wait or given up.
export async function intentReady({ engine, run, hold, giveUp, now }, backend, agent, intent) {
  const changed = run.providerSessionKey && agent.sessionKey && agent.sessionKey !== run.providerSessionKey;
  if (hold.intent) {
    if (changed) giveUp("The provider conversation changed and cannot be safely resumed.");
    return !changed;
  }
  if (!await readyToSend(backend, run.backend, agent, run.providerSessionKey)) {
    if (agent.status === "error" || changed) giveUp("The original agent cannot accept a resume message.");
    return false;
  }
  // Under the run lock, and only while the run is still suspended: a hand-off that cancelled it first wins, and no
  // resume message goes to the old session.
  let wrote = false;
  updateRun(engineState(engine), run.run, (cur) => {
    if (cur.state !== "suspended") return null;
    wrote = true;
    return { providerSessionKey: run.providerSessionKey ?? agent.sessionKey ?? null, suspension: { ...hold, intent } };
  }, now);
  return wrote;
}

// Whether the bound session already holds the report schema: a session APM created got it in its first prompt, so its
// continued turn carries the short contract. An external session (the maintainer's own, bound by a hand-back) never got
// a first APM prompt, so each of its turns carries the full schema.
const schemaSent = (run) => run.backend?.external !== true;

// Sends the resume message; a quota rejection suspends the run again, any other send error propagates.
async function sendResume({ engine, run, hold, now, out }, backend, { decision, continuation, intent }) {
  try {
    const rebuilt = continuation ? await engine.launcher.build({ ...continuation.job, continued: schemaSent(run) }, decision, run) : null;
    if (rebuilt) recordVersion(engine, run, rebuilt, now);
    const message = continuation
      ? `Continue in this issue's existing workspace. This is a new APM run. Check Git and GitHub before repeating completed actions.\n\n${rebuilt.prompt}`
      : `Resume APM run ${run.run} after a temporary provider quota error. Continue the original task in this workspace from the current state. Check Git and GitHub for completed side effects before repeating any actions. Finish with the original apm-report for this run.`;
    await deliverMessage(backend, run.backend, message, intent.id, Boolean(hold.intent || continuation));
    if (rebuilt?.kitVersion && run.ref?.issue) recordSessionKitVersion(engine.state, run.ref.issue, rebuilt.kitVersion, now);
    if (rebuilt?.kitVersion && run.ref?.issue) recordSessionGuidance(engine.state, run.ref.issue, rebuilt.guidanceHash ?? null, now);
  } catch (error) {
    const rejection = quotaRejection(run.provider, error, now, now, hold.failures);
    if (!rejection) {
      // The send threw, but the message may still have been delivered (a lost response): only clear the intent
      // when deliveryOf confirms it was not delivered, so a phantom probe stops starving siblings on the pool
      // while a delivered or unknown probe keeps its retry path (skip readyToSend, dedupe by message id).
      const delivery = await deliveryOf(engine, { ...run, suspension: { ...hold, intent } });
      if (delivery === "none") {
        updateRun(engineState(engine), run.run, { note: `resume send failed: ${error.message}`, suspension: { ...hold, intent: null } }, now);
      }
      throw error;
    }
    suspendRun(engine, run, rejection, { id: hold.failedTurn });
    out.push({ run: run.run, to: "suspended" });
    return;
  }
  out.push(resumedRun(engine, run, hold, intent, now));
}

// A run with no agent session yet (it was queued to start): created again when it may start, else given up.
async function createStep({ engine, snap, run, hold, giveUp, now, out }, backend, resumeCreate, { rateLimited }) {
  if (!resumeCreate || !run.startIntent || engine.launcher?.backend !== backend.kind) return giveUp("This run has no recoverable agent session.");
  // A verifier or reviewer stays suspended while the start hold applies (a red head is the verifier's own business).
  if (heldRun(engine, snap, run, now, { rateLimited })) return;
  const starting = transition(engineState(engine), run.run, "starting", { quotaRecoveries: hold.failures, quotaProbe: hold.pool, quotaSince: hold.since ?? hold.observedAt ?? null }, now);
  const created = await resumeCreate(starting, backend);
  out.push({ run: run.run, to: created.state });
}

export async function resumeSuspended(engine, snap, resumeCreate, { rateLimited = false, skillsDrift = engine.skillsDrift?.() ?? [] } = {}) {
  if (engine.dryRun) return [];
  const out = [];
  const now = engine.now();
  const gates = runtimeGates(engine.store ?? null);
  for (const run of listRuns(engineState(engine), { state: "suspended" })) {
    const hold = run.suspension;
    if (!hold || run.goneAt) continue;
    const impl = run.role === "implementer" && Boolean(run.ref?.issue);
    const giveUp = (reason, cause = null) => out.push(impl ? handBack(engine, run, reason, now) : lose(engine, run, reason, now, cause));
    const step = { engine, snap, run, hold, impl, giveUp, now, out };
    try {
      if (await supersededStep(step)) continue;
      if (await giveWayStep(step, gates)) continue;
      // A stale-credentials run never resumes by itself: the same agent would fail again and loop. Its card, `quota
      // restored` or a `wait` answer (which clears the mark) moves it on.
      if (hold.staleCredentials) continue;
      await resumeStep(step, resumeCreate, { rateLimited, skillsDrift });
    } catch (e) {
      // One run's backend error must not stall every later suspended run this tick. The intent is left alone
      // here: it is only cleared by the send path, which knows whether the probe was delivered.
      engineState(engine).events.append({ kind: "resume.error", run: run.run, error: e.message }, now);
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

const git = (cwd, args) => defaultGit(cwd, ...args).trim();

// A worktree detached at the tip of the issue's branch, with a clean tree and the branch free in every other worktree,
// holds nothing a switch could lose (an agent detached it to review the pushed head): put it back on the branch.
// Returns the branch name, or null in any other case (or when a git command fails), which stays unusable.
function reattach(engine, b, want) {
  try {
    const head = git(b.worktree, ["rev-parse", "--verify", "HEAD"]);
    const candidates = [want, want.replace(/\//g, "-")];
    const branch = candidates.find((name) => {
      try { return git(b.worktree, ["rev-parse", "--verify", `refs/heads/${name}`]) === head; } catch { return false; }
    });
    if (!branch) return null;
    if (git(b.worktree, ["status", "--porcelain"]) !== "") return null;
    const here = b.worktree;
    const listing = git(b.worktree, ["worktree", "list", "--porcelain"]);
    const taken = listing.split("\n\n").some((block) => {
      const lines = block.split("\n");
      const dir = lines.find((l) => l.startsWith("worktree "))?.slice(9);
      return dir && !samePath(dir, here) && lines.includes(`branch refs/heads/${branch}`);
    });
    if (taken) return null;
    git(b.worktree, ["switch", branch]);
    engineState(engine).events.append({ kind: "worktree.reattached", issue: b.issue, worktree: b.worktree, branch, head }, engine.now());
    return branch;
  } catch (e) {
    ignore("the worktree could not be reattached: reported as not on a branch", e);
    return null;
  }
}

// The bound implementer session of binding `b` when it can take the next turn: its agent still exists (not archived; Paseo reports an
// agent that is not running as `closed`, and a message wakes it with its conversation), its provider conversation is the one bound, it runs on the pinned provider and model (a maintainer re-pin
// changes them), and (Paseo) its workspace still has the issue's branch. The permission mode is checked by the caller
// (launchTurn); busyness and quota wait when the turn is sent (dispatchContinuation). Null otherwise: the recovery order
// goes on with a replacement. Throws when the backend cannot tell (status failed: a daemon disconnect or a timeout):
// the session's fate is unknown, so the caller waits instead of replacing a session that may be alive.
// Whether the bound session can take a turn: { agent } when it can, else { why } in plain words for the maintainer.
export async function liveSession(engine, b, backend) {
  const agent = await backend.status(b.agent);
  if (!agent || agent.archived) return { why: `its agent no longer exists${agent?.archived ? " (archived)" : ""}` };
  if (b.agent.sessionKey && agent.sessionKey && agent.sessionKey !== b.agent.sessionKey) return { why: "its agent now holds a different conversation" };
  if (b.agent.provider && (b.agent.provider !== b.provider || (b.agent.model ?? null) !== (b.model ?? null))) return { why: `its agent runs ${b.agent.provider}${b.agent.model ? `/${b.agent.model}` : ""}, but the issue is pinned to ${b.provider}${b.model ? `/${b.model}` : ""}` };
  // A Paseo workspace can be switched in its UI. Confirm it still has the issue's branch before sending. Worktrees
  // Paseo made before v3 name the branch with dashes (agent-issue-218 for agent/issue-218): the same branch.
  if (backend.kind === "paseo" && b.worktree) {
    const want = `${engine.config.branchPrefix}${b.issue}`;
    let branch = null;
    try {
      branch = git(b.worktree, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    } catch (e) {
      ignore("the worktree has no readable branch: reported as not on a branch below", e);
    }
    if (!branch) branch = reattach(engine, b, want);
    if (!branch) return { why: `its worktree ${b.worktree} is not on a branch (or is gone)` };
    if (branch !== want && branch !== want.replace(/\//g, "-")) return { why: `its worktree is on branch ${branch}, not ${want}` };
  }
  // A session APM did not create takes a turn only in the issue's own linked worktree, where its folder is today.
  const foreign = b.agent.external === true ? externalUnusable(engine.git ?? defaultGit, engine.config.root, engine.config.branchPrefix, b.issue, agent.handle?.cwd) : null;
  if (!foreign && b.agent.external === true && BYPASS_MODES.has(agent.modeId)) return { why: `its session is in the bypass mode ${agent.modeId}` };
  return foreign ? { why: foreign } : { agent };
}

// Switches a live agent to the run's permission mode (the role policy changed since the agent started). Never to a
// bypass mode. Returns the agent's view once it matches, else null.
export async function alignMode(engine, backend, run) {
  const expected = await expectedModeId(backend, run);
  if (!expected || BYPASS_MODES.has(expected) || typeof backend.setMode !== "function") return null;
  const view = await Promise.resolve(backend.setMode(run.backend, expected)).catch((e) => { ignore("mode reset refused by the backend; the session keeps its mode", e); return null; });
  if (!view || !await sessionModeMatches(backend, run, view)) return null;
  engineState(engine).events.append({ kind: "run.mode", run: run.run, agentId: run.backend?.agentId ?? null, mode: expected }, engine.now());
  return view;
}

// A prompt built again later (a held or resumed run) may come from a newer engine: the run record keeps what it was sent.
export const recordVersion = (engine, run, built, now) => built.experimentVersion ? updateRun(engineState(engine), run.run, { experimentVersion: built.experimentVersion }, now) : run;

// Sends a turn to the bound implementer session: waits while the agent is busy or its provider out of quota, switches
// its permission mode when the role policy changed, then delivers the turn's prompt (once, by message id).
export async function dispatchContinuation(engine, run, backend, { skillsDrift = engine.skillsDrift?.() ?? [] } = {}) {
  const now = engine.now();
  const session = run.session;
  const agent = await backend.status(run.backend);
  if (!agent || agent.archived) {
    return transition(engineState(engine), run.run, "lost", { note: "continuation: original agent no longer exists" }, now);
  }
  if (!await sessionModeMatches(backend, run, agent) && !await alignMode(engine, backend, run)) {
    return transition(engineState(engine), run.run, "lost", { note: "continuation: the agent's permission mode could not be switched" }, now);
  }
  const available = recoveryProviderStatus(engine, now);
  if (!available(run.provider, { startWork: false }).available) return run;
  const ctx = gatherAdmitContext(engine.config, engine.dir, { state: engine.state,
    store: engine.store, job: session.job, now,
    providerStatus: available,
    skillsDrift,
  });
  if (isActive(run)) ctx.active[run.role]--;
  const decision = admit({ ...session.job, provider: run.provider, model: run.model, effort: run.thinking, continuation: true, resumeRun: run.run, pinned: true }, ctx);
  if (!decision.ok) return run;
  const retry = Boolean(session.dispatchedAt);
  if (!retry) {
    if (!await readyToSend(backend, run.backend, agent, run.providerSessionKey)) return run;
    const last = await backend.lastTurn(run.backend);
    // The agent's error from before this turn is not the turn's own (recovery.mjs resumedDelivery, tick.mjs endedDelivery).
    const staleError = agent.lastFailure?.error ?? agent.lastError ?? null;
    Object.assign(session, { previousTurn: last?.id ?? last?.at ?? null, dispatchedAt: new Date(now).toISOString(), staleError });
    run = updateRun(engineState(engine), run.run, { providerSessionKey: run.providerSessionKey ?? agent.sessionKey ?? null, session }, now);
  } else if (run.providerSessionKey && agent.sessionKey && agent.sessionKey !== run.providerSessionKey) {
    return run;
  }
  const built = await engine.launcher.build({ ...session.job, continued: schemaSent(run) }, decision, run);
  run = recordVersion(engine, run, built, now);
  try {
    await deliverMessage(backend, run.backend, `Continue in this issue's existing workspace. This is a new APM run. Check Git and GitHub before repeating completed actions.\n\n${built.prompt}`, session.messageId, retry);
  } catch (error) {
    const rejection = quotaRejection(run.provider, error, now, now, run.quotaRecoveries);
    if (!rejection) throw error;
    return suspendRun(engine, run, rejection, { id: session.previousTurn });
  }
  if (built.kitVersion && run.ref?.issue) recordSessionKitVersion(engine.state, run.ref.issue, built.kitVersion, now);
  if (built.kitVersion && run.ref?.issue) recordSessionGuidance(engine.state, run.ref.issue, built.guidanceHash ?? null, now);
  // A PR may exist now: the session's name follows (`#2/impl` becomes `#2/PR5/impl`). Best effort, after the turn is sent.
  const title = runTitle(withPr(run, session.job?.pr), built.title);
  if (!isExternal(run.backend) && typeof backend.rename === "function" && title !== (agent.title ?? null)) {
    try {
      await backend.rename(run.backend, { title, workspaceTitle: built.workspaceTitle ?? null });
    } catch (e) {
      ignore("the bound session cannot be renamed: it keeps its name", e);
    }
  }
  const next = transition(engineState(engine), run.run, "running", {
    session: { ...session, job: null },
    delivery: { previousTurn: session.previousTurn, dispatchedAt: session.dispatchedAt, staleError: session.staleError ?? null },
  }, now);
  engineState(engine).events.append({ kind: "run.reused", run: run.run, from: session.previousRun, role: run.role, provider: run.provider, model: run.model, messageId: session.messageId }, now);
  return next;
}
