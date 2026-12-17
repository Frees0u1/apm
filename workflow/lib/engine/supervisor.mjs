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
//   to the maintainer via `sendNotify`, and can queue a one-time verifier re-run when a passed verifier has a stale
//   `targetHead`.
import crypto from "node:crypto";
import { pausedWork } from "../config/runtime.mjs";
import { sendNotify } from "../notify.mjs";
import { VERDICT_LABELS } from "../protocol.mjs";
import { allParticipatingTargets } from "../providers.mjs";
import { awaitsMaintainer } from "../status.mjs";
import { verifiedFor } from "../verdict.mjs";
import { capacityFor } from "./admit.mjs";
import { openDecisions } from "./decisions.mjs";
import { listBindings } from "./implementers.mjs";
import { readMergeQueue } from "./merge-queue.mjs";
import { bindingRunId } from "./permissions.mjs";
import { quotaCheck, quotaSettingsFor, readUsage, usageFor } from "./quota.mjs";
import { ACTIVE_STATES, activeByRole, listRuns } from "./runs.mjs";
import { ciState } from "./snapshot.mjs";
import { readStalls } from "./stalls.mjs";
import { engineState } from "./state/index.mjs";

const SAFE_ID = /^[a-zA-Z0-9_.:-]{1,160}$/;
const FULL_SHA = /^[a-f0-9]{40}$/;

export const IDLE_DELAY_MS = 180_000;
export const PERMISSION_DELAY_MS = 4_000;
export const PERMISSION_RETRY_MS = 90_000;
export const REVIEW_RETRY_MS = 150_000;
export const UNDELIVERED_ALERT_MS = 600_000;
export const ALERT_COOLDOWN_MS = 300_000;
export const MAX_DELIVERY_ATTEMPTS = 2;

const safeId = (x) => (typeof x === "string" && SAFE_ID.test(x) ? x : null);
const sha = (x) => (typeof x === "string" && FULL_SHA.test(x) ? x : null);
const hash = (x) => crypto.createHash("sha256").update(String(x)).digest("hex").slice(0, 24);
const labelNames = (item) => (item?.labels ?? []).map((x) => (typeof x === "string" ? x : x?.name)).filter(Boolean);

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
// recorded heads match `head`, with no live runs on the PR and no newer implementer run admitted at or after the pass.
export function prApprovalProof(pr, head, runs) {
  if (!Number.isSafeInteger(pr) || !sha(head)) throw new Error("Expected a PR number and full 40-char SHA");
  const rows = (runs ?? [])
    .filter((r) => r?.ref?.pr === pr)
    .sort((a, b) => Date.parse(b?.times?.admitted ?? 0) - Date.parse(a?.times?.admitted ?? 0));
  const last = rows.find((r) => r.role === "verifier");
  const live = rows.some((r) => ACTIVE_STATES.includes(r.state) || r.state === "suspended");
  const newer = Boolean(last) && rows.some((r) => r.role === "implementer" && Date.parse(r.times?.admitted ?? 0) >= Date.parse(last.times?.admitted ?? 0));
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
    && pr.baseRefName === (snap?.defaultBranch || "main")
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

// Selects supervisor events from the panel view and GitHub snapshot.
// Pure function: takes (panel, snap, priorState, now, { mode }) and returns { quota, out, idleSince }.
export function selectSupervisorEvents(panel, snap, prior = {}, now = Date.now(), { mode = "autopilot" } = {}) {
  if (mode === "idle") {
    return { quota: prior?.quota ?? { mode: "active", until: 0 }, out: [], idleSince: null };
  }
  const out = [];
  const add = (id, msg, kind = "info", fact = null) => out.push({ key: hash(id), msg, kind, ...(fact ? { fact } : {}) });

  const providers = panel?.providers ?? [];
  const isProviderExhausted = (x) => {
    const pausePct = x?.status?.pausePercent ?? 98;
    return x?.status?.kind === "threshold" || (x?.quota?.windows ?? []).some((w) => (w.usedPercent ?? 0) >= pausePct);
  };
  const available = providers.some((x) => x.status?.available && !isProviderExhausted(x));
  const exhausted = providers.length > 0 && !available && providers.every(isProviderExhausted);
  let quota = prior?.quota ?? { mode: "active", until: 0 };
  if (mode === "autopilot") {
    if (exhausted) {
      const resets = providers
        .flatMap((x) => [x.status?.resetsAt, ...(x.quota?.windows ?? []).map((w) => w.resetsAt)])
        .map((t) => (t ? Date.parse(t) : NaN))
        .filter((t) => Number.isFinite(t));
      const until = resets.length ? Math.round(Math.min(...resets) / 60_000) : 0;
      quota = { until, mode: "pause" };
    } else if (prior?.quota?.mode === "pause" && available) {
      quota = { until: prior.quota.until, mode: "resume" };
    }
    if (quota.mode !== "active" && (quota.mode !== prior?.quota?.mode || quota.until !== prior?.quota?.until)) {
      add(`quota:${quota.mode}${quota.until}`, `quota ${quota.mode}`, "quota");
    }
  }

  const held = new Set((panel?.paused ?? []).map((v) => v.issue).filter(Boolean));
  const heldPrs = new Set((panel?.paused ?? []).map((v) => v.pr).filter(Boolean));
  const eligible = (r) => !held.has(r?.issue) && !heldPrs.has(r?.pr);
  const activeStates = new Set([...ACTIVE_STATES, "suspended"]);

  let idleSince = null;
  if (mode === "autopilot") {
    const pool = (snap?.issues ?? []).filter((i) => {
      const labels = labelNames(i);
      return !held.has(i.number)
        && labels.some((l) => l === "PendingPick" || l === "Backlog")
        && !labels.some((l) => ["Manual", "Blocked", "Working"].includes(l));
    }).map((i) => i.number).sort((a, b) => a - b);

    const isIdle = Boolean(
      pool.length
      && (panel?.queue ?? 0) === 0
      && (panel?.queued?.length ?? 0) === 0
      && available
      && !exhausted
      && !(panel?.permissions?.length)
      && !(panel?.decisions?.length)
      && !(panel?.stalls?.length)
      && !(panel?.toApprove?.length)
      && (panel?.capacity ?? []).some((c) => c.role === "implementer" && c.active === 0 && c.max > 0)
      && !(panel?.runtime ?? []).some((x) => x.kind === "pause" && !x.expired)
      && !(panel?.runs ?? []).some((r) => activeStates.has(r.state))
      && !Object.entries(panel?.health?.runs ?? {}).some(([k, n]) => activeStates.has(k) && n > 0),
    );
    idleSince = isIdle ? (prior?.idleSince ?? now) : null;
    if (isIdle && now - idleSince >= IDLE_DELAY_MS) {
      add(`idle:${idleSince}`, "idle pool check", "idle");
    }
  }

  for (const a of panel?.permissions ?? []) {
    if (eligible(a.ref) && a.request && now - Date.parse(a.at) >= PERMISSION_DELAY_MS) {
      add(`permission:${a.run}${a.request}`, "permission", "permission", permissionFact(a));
    }
  }
  for (const d of panel?.decisions ?? []) {
    if (eligible(d.ref) && /^d-\d+$/.test(d.id)) {
      add(`decision:${d.id}`, `decision ${d.id}`, "decision", { id: d.id });
    }
  }
  for (const b of panel?.stalls ?? []) {
    if (eligible(b) && b.key) {
      add(`stall:${b.key}${b.at}`, `stall ${hash(b.key)} issue=${Number(b.issue ?? 0)} pr=${Number(b.pr ?? 0)}`, "stall");
    }
  }

  if (mode === "autopilot") {
    const mqByPr = new Map([...(panel?.mergeQueue?.prs ?? []), ...(panel?.mergeQueue?.holds ?? [])].map((e) => [e.pr, e]));
    for (const r of panel?.toApprove ?? []) {
      const pr = snap?.prs?.find((x) => x.number === r.pr);
      if (!pr || !Number.isSafeInteger(r.pr) || !FULL_SHA.test(pr.headRefOid ?? "") || !pr.headRefOid.startsWith(r.head || "!")) continue;
      if (pr.isDraft || labelNames(pr).some((l) => ["Manual", "Working", "Blocked"].includes(l))) continue;
      const rows = (panel?.runs ?? []).filter((x) => x.ref?.pr === r.pr);
      if ((panel?.queued ?? []).some((x) => x.pr === r.pr) || rows.some((x) => activeStates.has(x.state))) continue;
      const latest = rows.filter((x) => x.role === "verifier").sort((a, b) => Date.parse(b.times?.admitted ?? 0) - Date.parse(a.times?.admitted ?? 0))[0];
      const issue = latest?.ref?.issue ?? mqByPr.get(r.pr)?.issue ?? null;
      if (!eligible({ issue, pr: r.pr })) continue;
      add(`review:${r.pr}${pr.headRefOid}:${latest?.run ?? ""}`, `review PR #${r.pr} ${pr.headRefOid}`, "review", { pr: r.pr, head: pr.headRefOid });
    }
  }

  for (const i of snap?.issues ?? []) {
    if (eligible({ issue: i.number }) && Number.isSafeInteger(i.number)) {
      const names = labelNames(i);
      if (names.includes("Blocked") && !names.includes("Manual")) {
        add(`blocked:${i.number}`, `blocked #${i.number}`, "blocked", { issue: i.number });
      }
    }
  }

  return { quota, out, idleSince };
}

// An event delivery is a lease. Only disappearance from the live view retires it.
// Tracks `permission` and `review` events across ticks with bounded retries and escalation alerts.
export function reconcileSupervisorEvents(out, prior = {}, now = Date.now(), { notified = () => false } = {}) {
  const items = {};
  const due = [];
  const alerts = [];
  const retired = [];
  for (const event of out) {
    const { key, kind } = event;
    if (kind !== "permission" && kind !== "review") continue;
    const item = items[key] = { ...(prior[key] ?? { attempts: 0, first: now }), kind };
    if (notified(event)) item.alerted = true;
    // An alert about a busy supervisor is not delivery. Keep unsent work eligible without suppressing later retries.
    if (!item.attempts) {
      if (!item.alerted && !item.undeliveredAlerted && now - item.first >= UNDELIVERED_ALERT_MS) alerts.push(event);
      due.push(event);
      continue;
    }
    if (item.alerted && kind === "permission") continue;
    if (now - item.sent < (kind === "review" ? REVIEW_RETRY_MS : PERMISSION_RETRY_MS)) continue;
    if (item.attempts < MAX_DELIVERY_ATTEMPTS) due.push(event);
    else if (!item.alerted) alerts.push(event);
  }
  for (const key of Object.keys(prior)) {
    if (!items[key]) retired.push({ key, kind: prior[key].kind });
  }
  return { items, due, alerts, retired };
}

export function markEventsDelivered(items, events, now = Date.now()) {
  for (const e of events) {
    if (items[e.key]) {
      items[e.key].sent = now;
      items[e.key].attempts++;
    }
  }
}

export function formatEventLines(events, items) {
  return events.map((x) => {
    const retry = items?.[x.key]?.attempts ? "(still pending on recheck; do not repeat completed actions) " : "";
    if (x.kind === "permission") return `${retry}permission ${JSON.stringify(x.fact)}`;
    if (x.kind === "review") return `${retry}review ${JSON.stringify(x.proof ?? x.fact)}`;
    return `${retry}${x.msg}`;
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
  const providers = allParticipatingTargets(engine.config).map((name) => {
    const q = usageFor(usage, name);
    const settings = quotaSettingsFor(engine.config, name);
    const status = quotaCheck(q, settings, now);
    return { name, quota: q, status };
  });
  const permissions = [];
  const seenPerm = new Set();
  for (const r of runs) {
    if (!ACTIVE_STATES.includes(r.state)) continue;
    for (const [request, state] of Object.entries(r.permissions || {})) {
      if (state !== "pending") continue;
      if (r.backend?.agentId) seenPerm.add(`${r.backend.agentId}:${request}`);
      permissions.push({ run: r.run, request, ref: r.ref ?? null, at: r.asks?.[request]?.at ?? r.times?.updated ?? new Date(now).toISOString() });
    }
  }
  for (const b of listBindings(st)) {
    if (!b?.agent?.agentId) continue;
    const run = bindingRunId(b);
    for (const [request, state] of Object.entries(b.permissions || {})) {
      if (state !== "pending" || seenPerm.has(`${b.agent.agentId}:${request}`)) continue;
      seenPerm.add(`${b.agent.agentId}:${request}`);
      permissions.push({ run, request, ref: { issue: b.issue, pr: b.pr ?? null }, at: b.asks?.[request]?.at ?? b.orphanLive?.at ?? new Date(now).toISOString() });
    }
  }
  const mqEntries = new Map([...(mergeQueue?.prs || []), ...(mergeQueue?.holds || [])].map((e) => [e.pr, e]));
  const toApprove = (snap?.prs || [])
    .filter((p) => {
      if (p.isDraft || labelNames(p).includes("Working")) return false;
      const e = mqEntries.get(p.number);
      if (e && e.stage !== "unknown" && e.head === p.headRefOid) return ["awaiting-approval", "stale-approval"].includes(e.stage);
      const verdict = p.complete === false ? (labelNames(p).includes(VERDICT_LABELS.pass) ? "pass" : null) : verifiedFor(p.comments || [], p.headRefOid, engine.config);
      return awaitsMaintainer({ isDraft: false, verdict, ci: ciState(p), conflicting: p.mergeable === "CONFLICTING", approved: (p.reviewItems || []).some((r) => r.approved && r.commit === p.headRefOid) });
    })
    .map((p) => ({ pr: p.number, title: p.title ?? null, head: p.headRefOid ? p.headRefOid.slice(0, 7) : null }));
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
// items to the maintainer via `sendNotify`, and (in autopilot) queues a one-time verifier re-run for stale-target PRs.
// Returns { state, fresh, alerts, reverified } to feed into `briefSupervisor`.
export function evaluateSupervisor(engine, { panel, snap, mode, now = engine.now(), enqueueJob = null }) {
  const st = engineState(engine);
  const doc = st.doc("supervisor");
  const old = doc.get() ?? { seen: [], items: {}, reverified: {} };
  const { quota, out, idleSince } = selectSupervisorEvents(panel, snap, old, now, { mode });
  const visible = new Set(out.map((x) => x.key));
  const seen = (old.seen ?? []).filter((k) => visible.has(k));
  const { items, due, alerts, retired } = mode === "autopilot"
    ? reconcileSupervisorEvents(out, old.items ?? {}, now)
    : { items: {}, due: [], alerts: [], retired: [] };
  for (const r of retired) st.events.append({ kind: "supervisor.retired", key: r.key, eventKind: r.kind }, now);

  const escalated = [];
  if (mode === "autopilot") {
    for (const event of alerts) {
      const item = items[event.key];
      if (!item || now - (item.lastAlert ?? 0) < ALERT_COOLDOWN_MS) continue;
      item.lastAlert = now;
      const busyWait = !item.attempts;
      if (busyWait) item.undeliveredAlerted = true;
      else item.alerted = true;
      const ref = event.fact?.pr ? `PR #${event.fact.pr}` : event.fact?.issue ? `#${event.fact.issue}` : event.msg;
      const what = event.kind === "review" ? "PR review" : "permission request";
      const why = busyWait ? "has been waiting while the supervisor was busy" : "is still pending after supervisor retries";
      sendNotify(engine.config, `${engine.repo}: supervisor could not finish ${what}`, `${ref} ${why}; check Paseo.`);
      st.events.append({ kind: "supervisor.escalate", key: event.key, eventKind: event.kind, ref: event.fact ?? null, reason: busyWait ? "busy" : "retries" }, now);
      escalated.push(event.key);
    }
  }

  const dueSet = new Set(due);
  const fresh = out.filter((x) => (items[x.key] ? dueSet.has(x) : !seen.includes(x.key)));

  const reverified = { ...(old.reverified ?? {}) };
  const queuedReverify = [];
  if (mode === "autopilot" && fresh.some((x) => x.kind === "review")) {
    const allRuns = listRuns(st);
    for (const x of fresh) {
      if (x.kind !== "review" || !x.fact?.pr || !x.fact?.head) continue;
      x.proof = prApprovalProof(x.fact.pr, x.fact.head, allRuns);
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

  // Keep `old.quota` on disk until `commitSupervisorDelivery` succeeds when a fresh quota transition is pending, so a
  // busy or quota-paused supervisor agent never loses the transition before it is delivered.
  const hasFreshQuota = fresh.some((x) => x.kind === "quota");
  const persisted = { quota: hasFreshQuota ? (old.quota ?? { mode: "active", until: 0 }) : quota, idleSince, items, seen, reverified };
  doc.set(persisted);
  return { state: { ...persisted, pendingQuota: quota }, fresh, escalated, queuedReverify };
}

// Records that `fresh` events were delivered to the supervisor agent.
export function commitSupervisorDelivery(engine, state, fresh, now = engine.now()) {
  const items = structuredClone(state.items ?? {});
  markEventsDelivered(items, fresh, now);
  const seen = [...(state.seen ?? []), ...fresh.filter((x) => !items[x.key]).map((x) => x.key)];
  const { pendingQuota, ...rest } = state;
  const next = { ...rest, quota: pendingQuota ?? rest.quota, items, seen };
  engineState(engine).doc("supervisor").set(next);
  return next;
}
