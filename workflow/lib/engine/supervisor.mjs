// The supervisor's event selection, evidence, lease-based retry and escalation (workflow/spec/supervisor.md).
//
// Ported from the local event supervisor (.apm/supervisor/{watcher,reconcile,evidence}.mjs) into the engine so every
// repository gets deterministic event selection, deduplication, retry caps and maintainer escalation under one state
// directory (`supervisor.json`), governed by the live supervisor mode (idle | copilot | autopilot).
//
// - idle: selects nothing; no agent is started or briefed (0 tokens).
// - copilot: selects advisory events (open decisions, stalls, blocked issues, pending permissions) so the supervisor
//   writes advice on decision cards in `report.language` and reports blockers; takes no action.
// - autopilot: selects all events (quota pause/resume, idle pool check, permissions, decisions, stalls, PRs ready for
//   automated approval, blocked issues), tracks delivery leases for permissions and reviews, escalates unresolved items
//   to the maintainer via `emitNotify`, and can queue a one-time verifier re-run when a passed verifier has a stale
//   `targetHead`.
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { shortSha } from "../../../shared/helpers.mjs";
import { labelNames } from "../../../shared/queue-order.mjs";
import { pausedWork } from "../config/runtime.mjs";
import { branchOrGuess } from "../default-branch.mjs";
import { emitNotify } from "../notify.mjs";
import { VERDICT_LABELS } from "../protocol.mjs";
import { allParticipatingTargets } from "../providers.mjs";
import { awaitsMaintainer } from "../status.mjs";
import { verifiedFor } from "../verdict.mjs";
import { approvedOnHead, snapshotReviews } from "../supervisor-approval.mjs";
import { capacityFor } from "./admit.mjs";
import { openDecisions } from "./decisions.mjs";
import { listBindings } from "./implementers.mjs";
import { readMergeQueue } from "./merge-queue.mjs";
import { pendingAsks } from "./permissions.mjs";
import { providerGate, readUsage, usageFor } from "./quota.mjs";
import { recoveryProviderStatus } from "./recovery.mjs";
import { ACTIVE_STATES, activeByRole, listRuns } from "./runs.mjs";
import { ciState } from "./snapshot.mjs";
import { readStalls } from "./stalls.mjs";
import { engineState } from "./state/index.mjs";
import { pruneSupervisorOutcomes } from "./supervisor-status.mjs";

const SAFE_ID = /^[a-zA-Z0-9_.:-]{1,160}$/;
const FULL_SHA = /^[a-f0-9]{40}$/;

export const IDLE_DELAY_MS = 180_000;
export const PERMISSION_DELAY_MS = 4_000;
export const UNDELIVERED_ALERT_MS = 600_000;
export const ALERT_COOLDOWN_MS = 300_000;
export const DEFAULT_DELIVERY = { maxDeliveries: 3, windowMinutes: 60 };
export const MAX_DELIVERIES_LIMIT = 10;

// The redelivery schedule of `supervisor.delivery` in `{ max, windowMs }` form.
export function deliveryOf(config) {
  const d = config?.supervisor?.delivery ?? {};
  return {
    max: Number.isInteger(d.maxDeliveries) && d.maxDeliveries >= 1 ? Math.min(d.maxDeliveries, MAX_DELIVERIES_LIMIT) : DEFAULT_DELIVERY.maxDeliveries,
    windowMs: (typeof d.windowMinutes === "number" && d.windowMinutes > 0 ? d.windowMinutes : DEFAULT_DELIVERY.windowMinutes) * 60_000,
  };
}

const safeId = (x) => (typeof x === "string" && SAFE_ID.test(x) ? x : null);
const sha = (x) => (typeof x === "string" && FULL_SHA.test(x) ? x : null);
const hash = (x) => crypto.createHash("sha256").update(String(x)).digest("hex").slice(0, 24);

// Safe, structured permission identity extracted from a pending ask (never passes raw shell strings as commands).
export function permissionFact(ask) {
  return {
    run: safeId(ask?.run),
    request: safeId(ask?.request),
    issue: Number.isSafeInteger(ask?.ref?.issue) ? ask.ref.issue : null,
    pr: Number.isSafeInteger(ask?.ref?.pr) ? ask.ref.pr : null,
  };
}

// Verifies from the complete run list whether a PR's current 40-char head SHA has a recorded `verifier` pass whose
// recorded heads match `head`, with no live runs on the PR and no newer implementer run admitted at or after the pass
// (a recorded `awaiting-approval` handover on the same `head` does not count as newer).
export function prApprovalProof(pr, head, runs) {
  if (!Number.isSafeInteger(pr) || !sha(head)) throw new Error("Expected a PR number and full 40-char SHA");
  const rows = (runs ?? [])
    .filter((r) => r?.ref?.pr === pr)
    .sort((a, b) => Date.parse(b?.times?.admitted ?? 0) - Date.parse(a?.times?.admitted ?? 0));
  const last = rows.find((r) => r.role === "verifier");
  const live = rows.some((r) => ACTIVE_STATES.includes(r.state) || r.state === "suspended");
  // A later implementer run that handed over on the verified head without a new commit (body-only update) keeps the proof.
  const sameHeadHandover = (r) => r.state === "recorded"
    && r.result?.status === "awaiting-approval"
    && sha(r.result?.head) === head
    && (r.targetHead == null || r.targetHead === head);
  const newer = Boolean(last) && rows.some((r) => r.role === "implementer" && Date.parse(r.times?.admitted ?? 0) >= Date.parse(last.times?.admitted ?? 0) && !sameHeadHandover(r));
  const resultHead = sha(last?.result?.head);
  const targetHead = sha(last?.targetHead);
  const heads = [last?.result?.head, last?.targetHead].filter((h) => h != null);
  const pass = last?.state === "recorded"
    && last?.result?.status === "pass"
    && heads.length > 0
    && heads.every((h) => h === head)
    && Boolean(safeId(last.run))
    && !live
    && !newer;
  return {
    pr,
    head,
    issue: Number.isSafeInteger(last?.ref?.issue) ? last.ref.issue : null,
    recorded: last?.state === "recorded",
    run: safeId(last?.run),
    resultHead,
    targetHead,
    verdict: safeId(last?.result?.status),
    live,
    newer,
    verified: Boolean(pass),
  };
}

// True when a PR's latest verifier passed on `resultHead === head` but its `targetHead` was stale, and the PR meets
// every safety gate for a one-time verifier re-run.
export function recoverableStaleTarget(proof, panel, snap) {
  const pr = snap?.prs?.find((x) => x.number === proof.pr);
  const providers = panel?.providers ?? [];
  const providerAvailable = providers.some((x) => x.status?.available);
  return Boolean(
    proof.run
    && proof.recorded
    && proof.verdict === "pass"
    && !proof.live
    && !proof.newer
    && proof.resultHead === proof.head
    && proof.targetHead
    && proof.targetHead !== proof.head
    && Number.isSafeInteger(proof.issue)
    && proof.issue > 0
    && pr?.headRefOid === proof.head
    && pr.complete
    && pr.baseRefName === branchOrGuess(snap?.defaultBranch, "supervisor stale-target check")
    && pr.isCrossRepository === false
    && pr.checkState === "SUCCESS"
    && pr.mergeable === "MERGEABLE"
    && pr.reviewDecision === "REVIEW_REQUIRED"
    && panel?.mergeQueue?.holds?.some((h) => h.issue === proof.issue && h.pr === proof.pr && h.head === proof.head && !h.outside && h.stage === "awaiting-approval")
    && providerAvailable
    && !(panel?.paused ?? []).some((x) => x.issue === proof.issue)
    && !(panel?.decisions ?? []).some((x) => x.ref?.issue === proof.issue)
    && !(panel?.queued ?? []).some((x) => x.issue === proof.issue)
    && snap?.issues?.some((i) => i.number === proof.issue && !labelNames(i).some((l) => ["Manual", "Blocked"].includes(l))),
  );
}

const ACTIVE_RUN_STATES = new Set([...ACTIVE_STATES, "suspended"]);
const makeEvent = (id, msg, kind = "info", fact = null) => ({ key: hash(id), msg, kind, ...(fact ? { fact } : {}) });

function isProviderExhausted(provider) {
  const status = provider?.status;
  // A provider held by a recovery probe was a threshold block before the probe kind existed: it still counts as out.
  if (["threshold", "probe"].includes(status?.kind)) return true;
  if (status?.kind === null && status?.available === true) return false;
  const pausePct = status?.pausePercent ?? 98;
  return (provider?.quota?.windows ?? []).some((w) => (w.usedPercent ?? 0) >= pausePct);
}

function providerQuota(providers) {
  const available = providers.some((x) => x.status?.available && !isProviderExhausted(x));
  const exhausted = providers.length > 0 && !available && providers.every(isProviderExhausted);
  return { available, exhausted };
}

function quotaEvent(providers, prior, { available, exhausted, mode }) {
  let quota = prior?.quota ?? { mode: "active", until: 0 };
  if (mode !== "autopilot") return { quota, event: null };
  if (exhausted) {
    // Prefer the blocked providers' status.resetsAt so a short non-blocking window (e.g. session during a weekly block)
    // does not shorten `until` and re-emit quota pause on every session roll. Fall back to window resetsAt only when
    // status.kind is absent.
    const statusResets = providers
      .map((x) => (x.status?.resetsAt ? Date.parse(x.status.resetsAt) : NaN))
      .filter((t) => Number.isFinite(t));
    const resets = statusResets.length ? statusResets : providers
      .filter((x) => x.status?.kind == null)
      .flatMap((x) => (x.quota?.windows ?? []).map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : NaN)))
      .filter((t) => Number.isFinite(t));
    const until = resets.length ? Math.round(Math.min(...resets) / 60_000) : 0;
    quota = { until, mode: "pause" };
  } else if (prior?.quota?.mode === "pause" && available) {
    quota = { until: prior.quota.until, mode: "resume" };
  }
  const changed = quota.mode !== "active" && (quota.mode !== prior?.quota?.mode || quota.until !== prior?.quota?.until);
  return { quota, event: changed ? makeEvent(`quota:${quota.mode}${quota.until}`, `quota ${quota.mode}`, "quota") : null };
}

function hasReadyPool(snap, held) {
  return (snap?.issues ?? []).some((i) => {
    const labels = labelNames(i);
    return !held.has(i.number)
      && labels.some((l) => l === "Ready" || l === "Backlog")
      && !labels.some((l) => ["Manual", "Blocked", "Working"].includes(l));
  });
}

function hasActiveWork(panel) {
  if (!panel) return false;
  if ((panel.queue ?? 0) !== 0 || (panel.queued?.length ?? 0) !== 0) return true;
  const pending = [panel.permissions, panel.decisions, panel.stalls, panel.toApprove];
  if (pending.some((list) => list?.length)) return true;
  if ((panel.runs ?? []).some((r) => ACTIVE_RUN_STATES.has(r.state))) return true;
  return Object.entries(panel.health?.runs ?? {}).some(([k, n]) => ACTIVE_RUN_STATES.has(k) && n > 0);
}

function isIdlePool(panel, snap, held, { available, exhausted }) {
  if (!available || exhausted || hasActiveWork(panel)) return false;
  if (!(panel?.capacity ?? []).some((c) => c.role === "implementer" && c.active === 0 && c.max > 0)) return false;
  if ((panel?.runtime ?? []).some((x) => x.kind === "pause" && !x.expired)) return false;
  return hasReadyPool(snap, held);
}

function idleEvent(panel, snap, prior, now, { held, available, exhausted, mode }) {
  if (mode !== "autopilot") return { idleSince: null, event: null };
  const idle = isIdlePool(panel, snap, held, { available, exhausted });
  const idleSince = idle ? (prior?.idleSince ?? now) : null;
  const event = idle && now - idleSince >= IDLE_DELAY_MS ? makeEvent(`idle:${idleSince}`, "idle pool check", "idle") : null;
  return { idleSince, event };
}

function permissionEvents(panel, eligible, now) {
  const events = [];
  for (const a of panel?.permissions ?? []) {
    if (a.async || !eligible(a.ref) || !a.request || !(now - Date.parse(a.at) >= PERMISSION_DELAY_MS)) continue;
    events.push(makeEvent(`permission:${a.run}${a.request}`, "permission", "permission", permissionFact(a)));
  }
  return events;
}

function decisionEvents(panel, eligible) {
  const events = [];
  for (const d of panel?.decisions ?? []) {
    if (!eligible(d.ref) || !/^d-\d+$/.test(d.id)) continue;
    events.push(makeEvent(`decision:${d.id}`, `decision ${d.id}`, "decision", { id: d.id }));
  }
  return events;
}

function stallEvents(panel, eligible) {
  const events = [];
  for (const b of panel?.stalls ?? []) {
    if (!eligible(b) || !b.key) continue;
    events.push(makeEvent(`stall:${b.key}${b.at}`, `stall ${hash(b.key)} issue=${Number(b.issue ?? 0)} pr=${Number(b.pr ?? 0)}`, "stall"));
  }
  return events;
}

function reviewPrFor(r, snap) {
  if (!Number.isSafeInteger(r.pr)) return null;
  const pr = snap?.prs?.find((x) => x.number === r.pr);
  if (!pr || !FULL_SHA.test(pr.headRefOid ?? "") || !pr.headRefOid.startsWith(r.head || "!")) return null;
  if (pr.isDraft || labelNames(pr).some((l) => ["Manual", "Working", "Blocked"].includes(l))) return null;
  return pr;
}

function reviewCandidate(r, { panel, snap, mqByPr, eligible, maintainers }) {
  const pr = reviewPrFor(r, snap);
  if (!pr) return null;
  const rows = (panel?.runs ?? []).filter((x) => x.ref?.pr === r.pr);
  if ((panel?.queued ?? []).some((x) => x.pr === r.pr) || rows.some((x) => ACTIVE_RUN_STATES.has(x.state))) return null;
  const latest = rows
    .filter((x) => x.role === "verifier")
    .sort((a, b) => Date.parse(b.times?.admitted ?? 0) - Date.parse(a.times?.admitted ?? 0))[0];
  const issue = latest?.ref?.issue ?? mqByPr.get(r.pr)?.issue ?? null;
  if (!eligible({ issue, pr: r.pr })) return null;
  // `approvedOnHead`: a maintainer's newest review on this very commit approves it (`reviewDecision` keeps an older
  // commit's approval after a push). Left out when the snapshot lacks the reviews or the maintainers are unknown.
  // A snapshot from before `reviewsComplete` existed falls back to `complete`.
  const known = Array.isArray(maintainers) && (pr.reviewsComplete ?? pr.complete) !== false;
  const fact = { pr: r.pr, head: pr.headRefOid, ...(known ? { approvedOnHead: approvedOnHead(snapshotReviews(pr), pr.headRefOid, maintainers) } : {}) };
  return makeEvent(`review:${r.pr}${pr.headRefOid}:${latest?.run ?? ""}`, `review PR #${r.pr} ${pr.headRefOid}`, "review", fact);
}

function reviewEvents(panel, snap, eligible, mode, maintainers) {
  if (mode !== "autopilot") return [];
  const mqByPr = new Map([...(panel?.mergeQueue?.prs ?? []), ...(panel?.mergeQueue?.holds ?? [])].map((e) => [e.pr, e]));
  const events = [];
  for (const r of panel?.toApprove ?? []) {
    const event = reviewCandidate(r, { panel, snap, mqByPr, eligible, maintainers });
    if (event) events.push(event);
  }
  return events;
}

function blockedEvents(snap, eligible) {
  const events = [];
  for (const i of snap?.issues ?? []) {
    if (!eligible({ issue: i.number }) || !Number.isSafeInteger(i.number)) continue;
    const names = labelNames(i);
    if (!names.includes("Blocked") || names.includes("Manual")) continue;
    events.push(makeEvent(`blocked:${i.number}`, `blocked #${i.number}`, "blocked", { issue: i.number }));
  }
  return events;
}

// Selects supervisor events from the panel view and GitHub snapshot.
// Pure function: takes (panel, snap, priorState, now, { mode }) and returns { quota, out, idleSince }.
export function selectSupervisorEvents(panel, snap, prior = {}, now = Date.now(), { mode = "autopilot", maintainers = null } = {}) {
  if (mode === "idle") {
    return { quota: prior?.quota ?? { mode: "active", until: 0 }, out: [], idleSince: null };
  }
  const providers = panel?.providers ?? [];
  const { available, exhausted } = providerQuota(providers);
  const { quota, event: qEvent } = quotaEvent(providers, prior, { available, exhausted, mode });
  const held = new Set((panel?.paused ?? []).map((v) => v.issue).filter(Boolean));
  const heldPrs = new Set((panel?.paused ?? []).map((v) => v.pr).filter(Boolean));
  const eligible = (r) => !held.has(r?.issue) && !heldPrs.has(r?.pr);
  const { idleSince, event: iEvent } = idleEvent(panel, snap, prior, now, { held, available, exhausted, mode });
  const out = [
    ...(qEvent ? [qEvent] : []),
    ...(iEvent ? [iEvent] : []),
    ...permissionEvents(panel, eligible, now),
    ...decisionEvents(panel, eligible),
    ...stallEvents(panel, eligible),
    ...reviewEvents(panel, snap, eligible, mode, maintainers),
    ...blockedEvents(snap, eligible),
  ];
  return { quota, out, idleSince };
}

// The event ledger (`ledger` in supervisor.json): one entry per live event, `id` = the event key:
// { id, kind, subject, deliveries: [iso...], acked: { at, by, reason } | null, first, alerted?, undeliveredAlerted?, lastAlert? }.
// An acked entry is never delivered again. An unacked entry is delivered `max` times within `windowMs` of its first
// delivery: delivery k+1 is due at first + windowMs * (2^k - 1) / (2^max - 1), so each pause is twice the one before.
// When the window ends, the entry is dead (`dead: { at }`): never delivered again, written once to the dead-letter log.
// Only disappearance from the live view retires an entry (so a key that returns is a new item).
// An ack for an id the ledger does not know yet is a tombstone (`kind: null`): it applies if the event appears within
// ACK_TOMBSTONE_MS, then it is dropped.
export const ACK_TOMBSTONE_MS = 600_000;
const iso = (ms) => new Date(ms).toISOString();

// The ledger of a supervisor.json document. A document in the old format (`seen` keys, `items` leases) becomes a ledger:
// a `seen` key is acked (reason "migrated", so no backlog is briefed) and a lease keeps its delivery count.
export function ledgerOf(doc, now = Date.now()) {
  if (doc?.ledger) return doc.ledger;
  const ledger = {};
  for (const id of doc?.seen ?? []) ledger[id] = { id, kind: null, subject: null, deliveries: [], acked: { at: iso(now), by: "engine", reason: "migrated" }, first: now };
  for (const [id, { attempts = 0, sent = now, kind = null, ...rest }] of Object.entries(doc?.items ?? {})) {
    ledger[id] = { first: now, ...rest, id, kind, subject: null, deliveries: Array(attempts).fill(iso(sent)), acked: null };
  }
  return ledger;
}

// Selects what is due from `out` against the `prior` ledger. Returns the next ledger, the events due for delivery, the
// events to escalate (permission and review only), the entries that just became dead and the retired entries. Decision
// events keep their own channel.
// During a quiet period (`quiet`: the supervisor's provider is out of quota or paused) nothing is due, dead or escalated and
// no delivery is added; retirement goes on. An entry's `pausedMs` is the quiet time it lived through: the due, dead and
// "busy" tests add it to the entry's clock (see `shiftLedger`).
export function reconcileSupervisorEvents(out, prior = {}, now = Date.now(), { notified = () => false, live = null, delivery = deliveryOf(null), quiet = false } = {}) {
  const { max, windowMs } = delivery;
  const ledger = {};
  const due = [];
  const alerts = [];
  const dead = [];
  const retired = [];
  for (const event of out) {
    const { key, kind } = event;
    if (kind === "decision") continue;
    const item = ledger[key] = { id: key, deliveries: [], acked: null, first: now, ...prior[key], kind, subject: event.fact ?? event.msg };
    if (item.acked) {
      // An entry the engine acked as "quiet-period" was not handled. After the period it is sent once more, as a line that
      // asks for a check of the live state (`commitSupervisorDelivery` then marks it "quiet-period-checked").
      if (!quiet && item.acked.by === "engine" && item.acked.reason === "quiet-period") due.push(event);
      continue;
    }
    if (notified(event)) item.alerted = true;
    if (quiet) continue;
    const escalates = kind === "permission" || kind === "review";
    const paused = item.pausedMs ?? 0;
    // An alert about a busy supervisor is not delivery. Keep unsent work eligible without suppressing later retries.
    if (!item.deliveries.length) {
      if (escalates && !item.alerted && !item.undeliveredAlerted && now - item.first - paused >= UNDELIVERED_ALERT_MS) alerts.push(event);
      due.push(event);
      continue;
    }
    // A dead entry waits for its escalation only (it repeats each tick until the cooldown lets it through).
    if (item.dead) {
      if (escalates && !item.alerted) alerts.push(event);
      continue;
    }
    const first = Date.parse(item.deliveries[0]) + paused;
    if (now - first >= windowMs) {
      item.dead = { at: iso(now) };
      dead.push(event);
      if (escalates && !item.alerted) alerts.push(event);
    } else if (!(item.alerted && kind === "permission") && item.deliveries.length < max && now >= first + (windowMs * (2 ** item.deliveries.length - 1)) / (2 ** max - 1)) due.push(event);
  }
  for (const [key, old] of Object.entries(prior)) {
    if (ledger[key]) continue;
    // An event the current mode does not select (for example a review in copilot) is still live: its entry stays as it is.
    if (live?.has(key)) ledger[key] = old;
    else if (old.kind === null) {
      if (now - Date.parse(old.acked?.at) < ACK_TOMBSTONE_MS) ledger[key] = old;
    } else retired.push({ key, kind: old.kind });
  }
  return { ledger, due, alerts, dead, retired };
}

// The ledger after a quiet period that began at `since` and ends at `now`: each entry's clock is moved by the part of the
// period it lived through (from `since`, or from its own start when it began during the period). Applied once, on the
// end of the period.
export function shiftLedger(ledger, since, now) {
  const out = {};
  for (const [key, item] of Object.entries(ledger)) {
    const started = item.deliveries?.length ? Date.parse(item.deliveries[0]) : item.first;
    const lived = now - Math.max(since, Number.isFinite(started) ? started : since);
    out[key] = lived > 0 ? { ...item, pausedMs: (item.pausedMs ?? 0) + lived } : item;
  }
  return out;
}

// With a brief id, the delivery is recorded once per brief: a retry that commits the same brief again adds nothing.
export function markEventsDelivered(ledger, events, now = Date.now(), briefId = null) {
  for (const e of events) {
    const item = ledger[e.key];
    if (!item || (briefId && item.lastBrief === briefId)) continue;
    if (briefId) item.lastBrief = briefId;
    item.deliveries.push(iso(now));
    if (item.acked?.reason === "quiet-period") item.acked = { ...item.acked, reason: "quiet-period-checked" };
  }
}

// Records an ack for each id. An id that is acked keeps its first ack. An id with no entry becomes a tombstone and is
// listed in `unknown`, not in `acked`: it may be a mistyped id. Returns { acked, already, unknown } (ids).
// A live review entry of a verified PR (`verdict: "pass"`) whose head has no maintainer approval (`approvedOnHead: false`)
// needs a skip reason to be acked. An entry without the field (an older engine) does not.
export const needsSkipApproval = (item) => Boolean(item) && !item.acked && item.kind === "review" && item.subject?.verdict === "pass" && item.subject?.approvedOnHead === false;

// True when a blocked review entry carries a usable PR and head for a live approval check.
const confirmablePair = (subject) => {
  const pr = Number(subject?.pr);
  const head = subject?.head;
  return Number.isSafeInteger(pr) && pr > 0 && typeof head === "string" && FULL_SHA.test(head) ? { pr, head } : null;
};

// With `skipApproval` (a reason text), each id that needs one records it in its ack; other ids keep their plain ack.
// `confirmed` holds the ids whose live GitHub reviews confirm a maintainer approval on the same PR and full head:
// they keep a plain ack with no `skipApproval` field, also when a skip reason is present for other ids.
export function ackLedger(ledger, ids, { by, reason = "", skipApproval = "", now = Date.now(), confirmed = null } = {}) {
  const acked = [];
  const already = [];
  const unknown = [];
  const confirmedSet = confirmed instanceof Set ? confirmed : new Set(confirmed ?? []);
  for (const id of ids) {
    const known = Boolean(ledger[id]);
    const item = ledger[id] ??= { id, kind: null, subject: null, deliveries: [], acked: null, first: now };
    if (item.acked) already.push(id);
    else {
      const skip = Boolean(skipApproval) && needsSkipApproval(item) && !confirmedSet.has(id);
      item.acked = { at: iso(now), by, reason, ...(skip ? { skipApproval } : {}) };
      (known ? acked : unknown).push(id);
    }
  }
  return { acked, already, unknown };
}

// `apm-flow supervisor ack`: writes under the state lock of supervisor.json, so it cannot be lost to an engine write.
// A new ack of a verified review with no approval on its head is refused unless `skipApproval` has a reason or the
// injected `isApprovedOnHead(pr, head)` confirms a live maintainer approval on the same PR and full head; the refusal
// is decided for the whole batch before any write, so no id of the batch is acked.
// Only the CLI sets `enforceApproval`: the engine's own acks (quiet period) never refuse. The CLI runs the live
// GitHub read before this call (once for each distinct PR and head pair) and passes a sync lookup here, so no network
// read runs inside the lock. A read error, unknown maintainers, a bad PR number or a bad SHA means no confirmation.
export function ackSupervisorEvents(state, ids, { by, reason = "", skipApproval = "", enforceApproval = false, now = Date.now(), isApprovedOnHead = null } = {}) {
  let result = { acked: [], already: [] };
  let blocked = [];
  let confirmed = new Set();
  const why = String(skipApproval ?? "").trim();
  state.doc("supervisor").update((cur) => {
    const next = { ...(cur ?? {}), ledger: structuredClone(ledgerOf(cur, now)) };
    blocked = enforceApproval ? [...new Set(ids)].filter((id) => needsSkipApproval(next.ledger[id])) : [];
    if (blocked.length && typeof isApprovedOnHead === "function") {
      for (const id of blocked) {
        const pair = confirmablePair(next.ledger[id]?.subject);
        if (!pair) continue;
        let ok = false;
        try {
          ok = isApprovedOnHead(pair.pr, pair.head) === true;
        } catch {
          ok = false;
        }
        if (ok) confirmed.add(id);
      }
      blocked = blocked.filter((id) => !confirmed.has(id));
    }
    if (blocked.length && !why) {
      throw Object.assign(new Error(`${blocked.join(", ")}: a verified review with no maintainer approval on its head; run \`apm-flow supervisor approve <pr> --head <sha>\`, or ack with --skip-approval <reason>. Nothing was acked.`), { code: "SKIP_APPROVAL_REQUIRED", ids: blocked });
    }
    result = ackLedger(next.ledger, ids, { by, reason, skipApproval: why, now, confirmed });
    return next;
  });
  if (result.acked.length) {
    const skipped = blocked.filter((id) => result.acked.includes(id));
    state.events.append({ kind: "supervisor.ack", ids: result.acked, by, reason, ...(skipped.length ? { skipApproval: why, skippedIds: skipped } : {}) }, now);
  }
  return result;
}

// A brief that failed on quota left its events undelivered for the whole period: the engine acks them (reason
// "quiet-period"), so they are neither briefed again nor dead letters. The supervisor checks the live state after the period.
export function ackQuietPeriod(engine, keys, now = engine.now()) {
  return keys.length ? ackSupervisorEvents(engineState(engine), keys, { by: "engine", reason: "quiet-period", now }) : { acked: [], already: [] };
}

// A brief that failed too often is dead: its events never go out again to any agent. Mark each ledger entry dead so
// `reconcileSupervisorEvents` never selects it again and it never becomes an event dead letter.
export function markBriefEventsDead(engine, keys, now = engine.now()) {
  if (!keys?.length) return;
  const at = new Date(now).toISOString();
  engineState(engine).doc("supervisor").update((cur) => {
    const next = { ...(cur ?? {}), ledger: structuredClone(ledgerOf(cur, now)) };
    let changed = false;
    for (const key of keys) {
      const item = next.ledger[key];
      if (!item || item.dead || item.acked) continue;
      item.dead = { at };
      changed = true;
    }
    return changed ? next : undefined;
  });
}

// Idle mode: the engine acks every live event (reason "idle") so a later switch to copilot or autopilot starts with no
// backlog. It selects as autopilot does (the widest view) and starts no agent.
export function idleAckSupervisor(engine, { panel, snap, now = engine.now() }) {
  const st = engineState(engine);
  st.doc("supervisor").update((cur) => {
    const old = cur ?? {};
    const { out } = selectSupervisorEvents(panel, snap, old, now, { mode: "autopilot", maintainers: engine.config?.maintainers });
    const { ledger, retired } = reconcileSupervisorEvents(out, ledgerOf(old, now), now, { delivery: deliveryOf(engine.config) });
    for (const item of Object.values(ledger)) item.acked ??= { at: iso(now), by: "engine", reason: "idle" };
    if (isDeepStrictEqual(ledger, old.ledger)) return undefined;
    for (const r of retired) st.events.append({ kind: "supervisor.retired", key: r.key, eventKind: r.kind }, now);
    return { ...old, ledger };
  });
}

export function formatEventLines(events, ledger) {
  return events.map((x) => {
    const id = `[${x.key}] `;
    const retry = ledger?.[x.key]?.acked?.reason === "quiet-period"
      ? "(the engine could not deliver this earlier: no quota. Check the live state; act only if work is left, then ack) "
      : ledger?.[x.key]?.deliveries.length ? "(already delivered: ack if handled; do not repeat completed actions) " : "";
    if (x.kind === "permission") return `${id}${retry}permission ${JSON.stringify(x.fact)}`;
    if (x.kind === "review") return `${id}${retry}review ${JSON.stringify(x.proof ?? x.fact)}`;
    return `${id}${retry}${x.msg}`;
  });
}

// Builds the lightweight panel view `selectSupervisorEvents` needs directly from engine state and snapshot (no cycle with panel.mjs).
export function buildSupervisorPanel(engine, snap, now = engine.now()) {
  const st = engineState(engine);
  const runs = listRuns(st, { since: now - 24 * 3600_000 });
  const queuedEntries = st.queue.get()?.jobs ?? [];
  const queued = queuedEntries.map((q) => q.job ?? q);
  const mergeQueue = readMergeQueue(st);
  const usage = readUsage(st);
  const runtime = engine.store ? engine.store.runtime() : [];
  const recoveryStatus = recoveryProviderStatus(engine, now);
  const providers = allParticipatingTargets(engine.config).map((name) => {
    const q = usageFor(engine.config, usage, name, now);
    const status = providerGate(engine.config, usage, [name], now, recoveryStatus);
    const quota = q ? { ...q, windows: q.windows.map((w) => ({ id: w.id ?? null, name: w.label ?? w.id, usedPercent: w.usedPct, resetsAt: w.resetsAt ?? null })) } : null;
    return { name, quota, status };
  });
  const permissions = pendingAsks(runs.filter((r) => ACTIVE_STATES.includes(r.state)), listBindings(st)).map(({ r, b, run, request, ask }) => (r
    ? { run, request, ref: r.ref ?? null, at: ask?.at ?? r.times?.updated ?? new Date(now).toISOString() }
    : { run, request, ref: { issue: b.issue, pr: b.pr ?? null }, at: ask?.at ?? b.orphanLive?.at ?? new Date(now).toISOString() }));
  const mqEntries = new Map([...(mergeQueue?.prs || []), ...(mergeQueue?.holds || [])].map((e) => [e.pr, e]));
  const toApprove = (snap?.prs || [])
    .filter((p) => {
      if (p.isDraft || labelNames(p).includes("Working")) return false;
      const e = mqEntries.get(p.number);
      if (e && e.stage !== "unknown" && e.head === p.headRefOid) return ["awaiting-approval", "stale-approval"].includes(e.stage);
      const verdict = p.complete === false ? (labelNames(p).includes(VERDICT_LABELS.pass) ? "pass" : null) : verifiedFor(p.comments || [], p.headRefOid, engine.config);
      return awaitsMaintainer({ isDraft: false, verdict, ci: ciState(p), conflicting: p.mergeable === "CONFLICTING", approved: (p.reviewItems || []).some((r) => r.approved && r.commit === p.headRefOid) });
    })
    .map((p) => ({ pr: p.number, title: p.title ?? null, head: shortSha(p.headRefOid) || null }));
  const active = activeByRole(runs);
  const capacity = ["implementer", "planner", "reviewer", "verifier"].map((role) => ({ role, active: active[role] || 0, max: capacityFor(engine.config, role) }));
  return {
    providers,
    paused: pausedWork(engine.store),
    permissions,
    decisions: openDecisions(st),
    stalls: readStalls(st),
    toApprove,
    queue: queued.length,
    queued,
    capacity,
    runtime,
    runs,
    health: st.doc("health").get(),
    mergeQueue,
  };
}

// Runs one supervisor event evaluation pass inside the engine: selects events, reconciles leases, escalates stuck
// items to the maintainer via `emitNotify`, and (in autopilot) queues a one-time verifier re-run for stale-target PRs.
// Returns { state, fresh, alerts, reverified } to feed into `briefSupervisor`.
// `quiet` is `{ until, reason, provider }` while the supervisor's provider is out of quota or paused, else null. The period is kept
// in supervisor.json (`quiet: { since, until, reason, provider }`), so a restart does not lose it.
export function evaluateSupervisor(engine, { panel, snap, mode, now = engine.now(), enqueueJob = null, quiet = null }) {
  const st = engineState(engine);
  // The whole read-modify-write runs under the state lock, so an ack that the CLI wrote earlier is in `old.ledger` and a
  // concurrent ack waits for the lock. Only the notification, which starts a process, runs after the lock.
  const notices = [];
  let result = null;
  st.doc("supervisor").update((cur) => {
    result = evaluateLocked(engine, st, cur ?? {}, { panel, snap, mode, now, enqueueJob, notices, quietNow: quiet });
    return result.persisted;
  });
  // The ledger key names the event, so two stuck requests on one issue never share a window key.
  for (const [id, vars, ref, key] of notices) emitNotify(engine.config, id, vars, { dir: engine.dir, now, repo: engine.repo, ref, ...(key ? { key } : {}) });
  return result.value;
}

function evaluateLocked(engine, st, old, { panel, snap, mode, now, enqueueJob, notices, quietNow }) {
  const { quota, out, idleSince } = selectSupervisorEvents(panel, snap, old, now, { mode, maintainers: engine.config?.maintainers });
  // Every review event gets the proof from all runs (not the panel's 24 h list) before reconciliation: the ledger subject
  // is this fact, so the subject, the brief and the ack guard always carry the same `verdict` and `approvedOnHead`.
  const reviews = out.filter((x) => x.kind === "review" && x.fact?.pr && x.fact?.head);
  if (reviews.length) {
    const allRuns = listRuns(st);
    for (const x of reviews) {
      x.proof = { ...prApprovalProof(x.fact.pr, x.fact.head, allRuns), ...(x.fact.approvedOnHead === undefined ? {} : { approvedOnHead: x.fact.approvedOnHead }) };
      x.fact.verdict = x.proof.verdict;
    }
  }
  // The quiet period: `since` stays while it lasts, `until` follows the reset time. When it ends, each entry's clock moves
  // by the time it lived through, once, here under the lock.
  let ledgerIn = ledgerOf(old, now);
  let quiet = old.quiet ?? null;
  if (quietNow) {
    const next = { since: quiet?.since ?? now, until: quietNow.until ?? null, reason: quietNow.reason, provider: quietNow.provider ?? null };
    if (!quiet) st.events.append({ kind: "supervisor.quiet", phase: "start", until: next.until, reason: next.reason, provider: next.provider }, now);
    else if (quiet.until !== next.until || quiet.reason !== next.reason || (quiet.provider ?? null) !== next.provider) st.events.append({ kind: "supervisor.quiet", phase: "update", until: next.until, reason: next.reason, provider: next.provider }, now);
    quiet = next;
  } else if (quiet) {
    ledgerIn = shiftLedger(ledgerIn, quiet.since, now);
    st.events.append({ kind: "supervisor.quiet", phase: "end", until: quiet.until, reason: quiet.reason, provider: quiet.provider ?? null, pausedMs: now - quiet.since }, now);
    quiet = null;
  }
  // Retirement follows the widest selection, so a copilot tick keeps the entries (and acks) of events only autopilot selects.
  const live = mode === "autopilot" ? null : new Set(selectSupervisorEvents(panel, snap, old, now, { mode: "autopilot", maintainers: engine.config?.maintainers }).out.map((x) => x.key));
  const delivery = deliveryOf(engine.config);
  const { ledger, due, alerts, dead, retired } = reconcileSupervisorEvents(out, ledgerIn, now, { live, delivery, quiet: Boolean(quiet) });
  for (const r of retired) st.events.append({ kind: "supervisor.retired", key: r.key, eventKind: r.kind }, now);
  const escalated = [];
  if (mode === "autopilot") {
    for (const event of alerts) {
      const item = ledger[event.key];
      if (!item || now - (item.lastAlert ?? 0) < ALERT_COOLDOWN_MS) continue;
      item.lastAlert = now;
      const busyWait = !item.deliveries.length;
      if (busyWait) item.undeliveredAlerted = true;
      else item.alerted = true;
      const ref = event.fact?.pr ? { kind: "pr", number: event.fact.pr } : event.fact?.issue ? { kind: "issue", number: event.fact.issue } : null;
      const what = event.kind === "review" ? "PR review" : "permission request";
      const why = busyWait ? "has been waiting while the supervisor was busy" : "is still pending after supervisor retries";
      notices.push(["supervisor.escalate", { what, why, msg: event.msg }, ref, `${event.key}:${busyWait ? "busy" : "retries"}`]);
      st.events.append({ kind: "supervisor.escalate", key: event.key, eventKind: event.kind, ref: event.fact ?? null, reason: busyWait ? "busy" : "retries" }, now);
      escalated.push(event.key);
    }
  }

  const dueSet = new Set(due);
  const fresh = out.filter((x) => dueSet.has(x));

  const reverified = { ...(old.reverified ?? {}) };
  const queuedReverify = [];
  if (mode === "autopilot" && fresh.some((x) => x.kind === "review")) {
    for (const x of fresh) {
      if (x.kind !== "review" || !x.fact?.pr || !x.fact?.head) continue;
      const revKey = `${x.fact.pr}:${x.fact.head}`;
      if (!reverified[revKey] && recoverableStaleTarget(x.proof, panel, snap)) {
        reverified[revKey] = { run: x.proof.run, at: new Date(now).toISOString() };
        if (enqueueJob) enqueueJob({ role: "verifier", issue: x.proof.issue, pr: x.proof.pr, cause: `supervisor:stale-target:${x.proof.run}` });
        st.events.append({ kind: "supervisor.reverify", pr: x.proof.pr, issue: x.proof.issue, head: x.proof.head, previousRun: x.proof.run }, now);
        queuedReverify.push(x.proof.pr);
      }
    }
  }

  // Prune reverified markers only when the PR is no longer open at that head SHA (never while a verifier is queued/running).
  if (snap?.prs) {
    const openPrHeads = new Set(snap.prs.map((p) => `${p.number}:${p.headRefOid}`));
    for (const k of Object.keys(reverified)) {
      if (!openPrHeads.has(k)) delete reverified[k];
    }
  }

  // Dead letters are the last step before the document write, so only that write can fail after the append (a failure in
  // the code above, for example a busy queue lock in enqueueJob, leaves no line). A failed write, or a crash after the
  // append, makes the next tick append the same line again: at least once, never lost.
  for (const event of dead) {
    const item = ledger[event.key];
    st.deadLetters.append({
      id: item.id,
      kind: item.kind,
      subject: item.subject,
      deliveries: item.deliveries,
      deadAt: item.dead.at,
      lastError: `no ack after ${item.deliveries.length} deliveries in ${Math.round(delivery.windowMs / 60_000)} min`,
    });
    st.events.append({ kind: "supervisor.dead-letter", key: event.key, eventKind: event.kind }, now);
  }

  // Keep `old.quota` on disk until `commitSupervisorDelivery` succeeds when a fresh quota transition is pending, so a
  // busy or quota-paused supervisor agent never loses the transition before it is delivered.
  // The same holds during a quiet period: nothing is due, so the transition stays pending until the first brief after it.
  const hasFreshQuota = fresh.some((x) => x.kind === "quota") || (Boolean(quiet) && out.some((x) => x.kind === "quota"));
  const outcomes = pruneSupervisorOutcomes(old.outcomes, now);
  const persisted = { quota: hasFreshQuota ? (old.quota ?? { mode: "active", until: 0 }) : quota, idleSince, ledger, reverified, ...(quiet ? { quiet } : {}), ...(Object.keys(outcomes).length ? { outcomes } : {}) };
  return { persisted, value: { state: { ...persisted, pendingQuota: quota }, fresh, escalated, queuedReverify } };
}

// Records that `fresh` events were delivered to the supervisor agent. It starts from the document as it is now, so an ack
// written while the delivery was in flight stays.
export function commitSupervisorDelivery(engine, state, fresh, now = engine.now(), briefId = null) {
  return engineState(engine).doc("supervisor").update((cur) => {
    const ledger = structuredClone(ledgerOf(cur ?? state, now));
    markEventsDelivered(ledger, fresh, now, briefId);
    const { pendingQuota } = state;
    return { ...(cur ?? state), quota: pendingQuota ?? cur?.quota ?? state.quota, ledger };
  });
}
