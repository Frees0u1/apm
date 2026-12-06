// The board's APM status panel reads one repository through `apm-flow engine panel --json` (docs/architecture-v2/06
// section 6.6): engine health, the overseer claim, cached preflight failures, the active profile, runtime entries,
// what waits on the maintainer (decisions, pending permission requests, PRs without a verdict, PRs to approve), runs,
// capacity and providers (with the quota gate admission applies). Files only: no GitHub call, no quota probe, no Paseo
// connection, so the board can ask often.
import path from "node:path";
import { activeOverseer, currentClaim } from "../overseer.mjs";
import { PREFLIGHT } from "../preflight.mjs";
import { VERDICT_LABELS } from "../protocol.mjs";
import { allParticipatingTargets, parseTarget } from "../providers.mjs";
import { currentQuota } from "../watch.mjs";
import { capacityFor } from "./admit.mjs";
import { openDecisions } from "./decisions.mjs";
import { pendingReviewJobs } from "./delivery.mjs";
import { activeByRole, isActive, listRuns } from "./runs.mjs";
import { pendingSignals } from "./signals.mjs";
import { readSnapshot } from "./snapshot.mjs";
import { readJson } from "./store.mjs";
import { engineStale, readHealth, readQueue } from "./tick.mjs";
import { attentionRuns, cachedProviderStatus } from "./cli.mjs";

// Runs that ended longer ago than this are left out unless they still need someone ("All · 24 h" on the board).
export const RECENT_MS = 24 * 3600_000;
// Expired runtime entries stay this long, struck through, then drop (06 section 6.3).
export const EXPIRED_SHOWN_MS = 10 * 60_000;
// The roles the Capacity line always shows; others only while one runs.
const CAPACITY_ROLES = ["implementer", "verifier", "lander", "reviewer"];
const names = (x) => (x.labels || []).map((l) => (typeof l === "string" ? l : l.name));

const slimRun = (r) => ({
  run: r.run, role: r.role, phase: r.phase, ref: r.ref, state: r.state, attempt: r.attempt ?? 1, provider: r.provider, model: r.model,
  startedBy: r.startedBy ?? null, times: r.times, note: r.note ?? null, agentId: r.backend?.agentId ?? null,
  result: r.result ? { status: r.result.status ?? null, summary: r.result.summary ?? null } : null,
  delivery: r.delivery ? { source: r.delivery.source ?? null, checked: r.delivery.checked ?? null, lastError: r.delivery.lastError ?? null, publishError: r.delivery.publishError ?? null } : null,
  routed: r.routed ?? null,
});

function runtimeEntries(store, now) {
  if (!store) return { entries: [], error: null };
  try {
    const all = store.runtime({ includeExpired: true });
    const entries = all
      .map((e) => ({ ...e, expired: typeof e.until === "string" && Date.parse(e.until) <= now }))
      .filter((e) => !e.expired || now - Date.parse(e.until) < EXPIRED_SHOWN_MS);
    return { entries, error: null };
  } catch (e) {
    return { entries: [], error: e.message };
  }
}

// The quota gate admit() applies (cachedProviderStatus) over a provider's targets: available when any target is; else
// the blocked target that resumes first. null when no participating target names the provider.
function gate(config, dir, targets, now) {
  if (!targets.length) return null;
  const st = targets.map((t) => {
    try {
      return cachedProviderStatus(config, dir, () => now)(t);
    } catch (e) {
      return { available: true, skipKind: null, detail: e.message, pausePercent: null, resetsAt: null };
    }
  });
  const open = st.find((s) => s.available);
  const blocked = st.filter((s) => !s.available).sort((a, b) => (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity))[0];
  const s = open ?? blocked;
  return { available: Boolean(open), kind: s.skipKind ?? null, detail: s.detail ?? null, pausePercent: s.pausePercent ?? null, resetsAt: s.resetsAt ? new Date(s.resetsAt).toISOString() : null };
}

function providers(config, dir, runs, pauses, now) {
  const targets = allParticipatingTargets(config);
  const allowed = [...new Set(targets.map((t) => parseTarget(t).provider))];
  const live = runs.filter(isActive);
  const names = [...new Set([...allowed, ...live.map((r) => parseTarget(r.provider || "").provider).filter(Boolean)])];
  return names.map((name) => {
    let quota = null;
    try {
      const q = currentQuota(config, dir, Infinity, name, { now, probe: false });
      if (q) quota = { error: q.error ?? null, windows: (q.windows || []).map((w) => ({ name: w.name, usedPercent: w.usedPercent ?? null, resetsAt: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null })) };
    } catch {
      quota = null;
    }
    return {
      name,
      allowed: allowed.includes(name),
      running: live.filter((r) => parseTarget(r.provider || "").provider === name).map((r) => ({ run: r.run, role: r.role, ref: r.ref })),
      pause: pauses.find((e) => e.provider && parseTarget(e.provider).provider === name) ?? null,
      quota,
      status: gate(config, dir, targets.filter((t) => parseTarget(t).provider === name), now),
    };
  });
}

// The panel's read model. config: the effective config; dir: the state directory; store: the ConfigStore.
export function panelState({ config, dir, store = null, now = Date.now() }) {
  const health = readHealth(dir);
  const claim = currentClaim(dir);
  const online = activeOverseer(dir, now);
  const preflight = readJson(path.join(dir, PREFLIGHT), null);
  const runtime = runtimeEntries(store, now);
  const live = runtime.entries.filter((e) => !e.expired);
  const runs = listRuns(dir);
  const snap = readSnapshot(dir);
  const queued = readQueue(dir);

  const permissions = runs.filter(isActive).flatMap((r) =>
    Object.entries(r.permissions || {})
      .filter(([, v]) => v === "pending")
      .map(([request]) => ({ run: r.run, request, role: r.role, provider: r.provider, model: r.model, ref: r.ref, agentId: r.backend?.agentId ?? null, ...(r.asks?.[request] ?? { subject: null, rule: null, pattern: null, at: r.times?.updated ?? null }) })));

  const noVerdict = pendingReviewJobs({ config, gh: null }, snap, runs, queued.map((q) => q.job)).map((j) => {
    const pr = snap?.prs?.find((p) => p.number === j.pr);
    return { pr: j.pr, issue: j.issue ?? null, title: pr?.title ?? null, since: pr?.updated_at ?? null };
  });
  const toApprove = (snap?.prs || [])
    .filter((p) => !p.isDraft && names(p).includes(VERDICT_LABELS.pass) && p.reviewDecision !== "APPROVED")
    .map((p) => ({ pr: p.number, title: p.title ?? null, head: p.headRefOid ? p.headRefOid.slice(0, 7) : null }));

  const active = activeByRole(runs);
  const capacity = [...new Set([...CAPACITY_ROLES, ...Object.keys(active)])].map((role) => ({ role, active: active[role] || 0, max: capacityFor(config, role) }));
  const recent = runs.filter((r) => isActive(r) || attentionRuns([r]).length || now - Date.parse(r.times?.updated || r.times?.admitted) < RECENT_MS);

  return {
    v: 1,
    at: new Date(now).toISOString(),
    health,
    stale: health ? engineStale(health, now) : null,
    overseer: claim ? { id: claim.id ?? null, host: claim.host ?? null, since: claim.since ?? null, seen: claim.seen ?? null, agentId: claim.paseoAgentId ?? null, online: Boolean(online) } : null,
    preflight: preflight ? { at: preflight.at ?? null, failed: (preflight.results || []).filter((c) => !c.ok).map((c) => ({ id: c.id, level: c.level ?? "error", detail: c.detail ?? "", fix: c.fix ?? null })) } : null,
    profile: { name: store?.active() ?? null, overrides: live.filter((e) => e.kind === "override").length },
    runtime: runtime.entries,
    runtimeError: runtime.error,
    decisions: openDecisions(dir).map((d) => ({ id: d.id, question: d.question, options: d.options, ref: d.ref, run: d.run, at: d.at })),
    permissions,
    noVerdict,
    toApprove,
    runs: recent.reverse().map(slimRun),
    attention: attentionRuns(runs).length,
    capacity,
    providers: providers(config, dir, runs, live.filter((e) => e.kind === "pause"), now),
    queue: queued.length,
    signals: pendingSignals(dir).length,
  };
}
