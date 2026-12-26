// Non-blocking mode: release role capacity and dispatch.maxOpenIssues slots when a run waits on maintainer
// permission/question input or a standby implementer binding waits on an open decision card past waitMinutes.
// The Paseo agent, worktree, branch, and binding stay intact so the task resumes cleanly once answered.
import { ignore } from "../../../shared/ignore.mjs";
import { capacityFor, orphanSlots } from "./admit.mjs";
import { openDecisions } from "./decisions.mjs";
import { bindingWaits, editBinding, listBindings } from "./implementers.mjs";
import { activeByRole, isActive, isPermissionWaiting, listRuns, updateRun } from "./runs.mjs";
import { engineState, stateOf } from "./state/index.mjs";

export const NON_BLOCKING_MIN_MINUTES = 1;
export const NON_BLOCKING_MAX_MINUTES = 300;
export const NON_BLOCKING_DEFAULT_MINUTES = 15;

// Parses a wait threshold as integer minutes (e.g. "15", 15, "15m", "1h", "1.5h").
// Accepts 1..300 minutes (1m..5h). Throws with code INVALID_WAIT_MINUTES on invalid or out-of-range values.
export function parseWaitMinutes(raw) {
  const err = (msg) => Object.assign(new Error(msg), { code: "INVALID_WAIT_MINUTES" });
  if (raw == null || raw === "") throw err(`wait must be between ${NON_BLOCKING_MIN_MINUTES}m and ${NON_BLOCKING_MAX_MINUTES}m (5h)`);
  let minutes;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) throw err(`wait must be a whole number of minutes (${NON_BLOCKING_MIN_MINUTES}..${NON_BLOCKING_MAX_MINUTES})`);
    minutes = raw;
  } else {
    const s = String(raw).trim();
    if (/^\d+$/.test(s)) {
      minutes = Number(s);
    } else {
      const m = /^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i.exec(s);
      if (!m) throw err(`invalid wait "${s}"; use minutes or hours like 15, 15m, 1h, 5h (${NON_BLOCKING_MIN_MINUTES}m..5h)`);
      const n = Number(m[1]);
      const unit = m[2].toLowerCase();
      const rawMinutes = unit.startsWith("h") ? n * 60 : n;
      if (!Number.isFinite(rawMinutes) || !Number.isInteger(rawMinutes)) {
        throw err(`wait "${s}" must resolve to a whole number of minutes (${NON_BLOCKING_MIN_MINUTES}..${NON_BLOCKING_MAX_MINUTES})`);
      }
      minutes = rawMinutes;
    }
  }
  if (minutes < NON_BLOCKING_MIN_MINUTES || minutes > NON_BLOCKING_MAX_MINUTES) {
    throw err(`wait ${minutes}m is out of range; allowed range is ${NON_BLOCKING_MIN_MINUTES}m..${NON_BLOCKING_MAX_MINUTES}m (1m..5h)`);
  }
  return minutes;
}

export function nonBlockingState(stateOrDir, config = null) {
  const st = stateOf(stateOrDir);
  const stored = st.doc("non-blocking").get(null);
  const cfgEnabled = Boolean(config?.dispatch?.nonBlocking?.enabled ?? false);
  const cfgWait = Number.isInteger(config?.dispatch?.nonBlocking?.waitMinutes)
    ? config.dispatch.nonBlocking.waitMinutes
    : NON_BLOCKING_DEFAULT_MINUTES;
  const hasRuntime = Boolean(stored && typeof stored === "object");
  const enabled = typeof stored?.enabled === "boolean" ? stored.enabled : cfgEnabled;
  const waitMinutes = Number.isInteger(stored?.waitMinutes) ? stored.waitMinutes : cfgWait;
  return {
    enabled,
    waitMinutes,
    updatedAt: stored?.updatedAt ?? null,
    updatedBy: stored?.updatedBy ?? null,
    source: hasRuntime ? "runtime" : "config",
  };
}

export function setNonBlocking(stateOrDir, config, { enabled, waitMinutes, by = "cli", now = Date.now() } = {}) {
  const st = stateOf(stateOrDir);
  const cur = nonBlockingState(st, config);
  const nextEnabled = enabled === undefined ? cur.enabled : Boolean(enabled);
  const nextWait = waitMinutes === undefined ? cur.waitMinutes : parseWaitMinutes(waitMinutes);
  const at = new Date(now).toISOString();
  const doc = {
    v: 1,
    enabled: nextEnabled,
    waitMinutes: nextWait,
    updatedAt: at,
    updatedBy: by || "cli",
  };
  st.doc("non-blocking").set(doc);
  st.events.append({ kind: "non-blocking.set", enabled: nextEnabled, waitMinutes: nextWait, by: doc.updatedBy }, now);
  return nonBlockingState(st, config);
}

export function hasFreeRoleSlot(runs, role, config, state = null) {
  const cap = capacityFor(config || {}, role);
  const used = (activeByRole(runs)[role] ?? 0) + (role === "implementer" && state ? orphanSlots(state, runs).length : 0);
  return used < cap;
}

function runWaitStartMs(r, now) {
  const askTimes = Object.values(r.asks || {})
    .map((a) => Date.parse(a?.at ?? ""))
    .filter(Number.isFinite);
  if (askTimes.length) return Math.min(...askTimes);
  const updated = Date.parse(r.times?.updated ?? "");
  return Number.isFinite(updated) ? updated : now;
}

function bindingOpenDecisions(decisions, b) {
  return decisions.filter((d) => d.ref?.issue === b.issue || (b.pr && d.ref?.pr === b.pr));
}

// Runs every tick after reconcile/route/askStep and before fill().
// Pass 1 (always): clears stale userWaitSuspended and delivers pendingResume when a role slot is free.
// Pass 2 (only when enabled): marks runs and standby bindings waiting past waitMinutes as userWaitSuspended.
export async function nonBlockingStep(engine) {
  const st = engineState(engine);
  const now = engine.now();
  const nb = nonBlockingState(st, engine.config);
  const out = {
    suspendedRuns: [],
    suspendedBindings: [],
    resumedRuns: [],
    clearedRuns: [],
    clearedBindings: [],
  };

  let runs = listRuns(st);
  const decisions = openDecisions(st);

  // Pass 1a: clear stale run suspensions and deliver queued permission resumes when a role slot is free.
  for (const r of runs) {
    const uws = r.userWaitSuspended;
    if (!uws) continue;
    const pending = uws.pendingResume ?? null;
    const stillPermissionWaiting = isActive(r) && r.state === "waiting" && (isPermissionWaiting(r) || Boolean(pending));
    if (!stillPermissionWaiting) {
      updateRun(st, r.run, { userWaitSuspended: null }, now);
      st.events.append({ kind: "non-blocking.clear", run: r.run, role: r.role, ref: r.ref ?? null, reason: "state-changed" }, now);
      out.clearedRuns.push(r.run);
      runs = runs.map((x) => (x.run === r.run ? { ...x, userWaitSuspended: null } : x));
      continue;
    }
    const backend = engine.backends?.[r.backend?.kind] ?? engine.backend ?? engine.launcher?.backend ?? null;
    if (pending && backend && r.backend) {
      if (!hasFreeRoleSlot(runs, r.role, engine.config, st)) continue;
      try {
        await backend.respondToPermission(r.backend, pending.requestId, pending.response);
        updateRun(st, r.run, (cur) => {
          const { [pending.requestId]: _a, ...asks } = cur.asks || {};
          return {
            permissions: { ...(cur.permissions || {}), [pending.requestId]: pending.decision },
            asks,
            userWaitSuspended: null,
          };
        }, now);
        st.events.append({ kind: "non-blocking.resume", run: r.run, role: r.role, ref: r.ref ?? null, request: pending.requestId, answer: pending.answer }, now);
        out.resumedRuns.push(r.run);
        runs = runs.map((x) => (x.run === r.run ? { ...x, userWaitSuspended: null } : x));
      } catch (e) {
        ignore("pendingResume delivery failed; will retry next tick", e);
      }
    }
  }

  // Pass 1b: clear stale binding suspensions when the binding started a turn or its open decisions closed.
  for (const b of listBindings(st)) {
    if (!b.userWaitSuspended) continue;
    const open = bindingOpenDecisions(decisions, b);
    if (b.turn || open.length === 0) {
      editBinding(st, b.issue, (cur, raw) => {
        if (!raw?.userWaitSuspended) return null;
        delete cur.userWaitSuspended;
        return cur;
      }, now);
      st.events.append({ kind: "non-blocking.clear", issue: b.issue, pr: b.pr ?? null, reason: b.turn ? "turn-started" : "decision-closed" }, now);
      out.clearedBindings.push(b.issue);
    }
  }

  if (!nb.enabled) return out;

  const thresholdMs = nb.waitMinutes * 60_000;
  const resumedSet = new Set(out.resumedRuns);
  runs = listRuns(st);

  // Pass 2a: suspend runs waiting on permission/question past thresholdMs.
  for (const r of runs) {
    if (r.userWaitSuspended || resumedSet.has(r.run)) continue;
    if (r.state !== "waiting" || !isPermissionWaiting(r)) continue;
    const sinceMs = runWaitStartMs(r, now);
    if (now - sinceMs < thresholdMs) continue;
    const uws = {
      at: new Date(now).toISOString(),
      since: new Date(sinceMs).toISOString(),
      reason: "permission",
      thresholdMinutes: nb.waitMinutes,
      pendingResume: null,
    };
    updateRun(st, r.run, { userWaitSuspended: uws }, now);
    st.events.append({ kind: "non-blocking.suspend", run: r.run, role: r.role, ref: r.ref ?? null, thresholdMinutes: nb.waitMinutes }, now);
    out.suspendedRuns.push(r.run);
  }

  // Pass 2b: suspend standby implementer bindings waiting on an open decision card past thresholdMs.
  const runStates = new Map(runs.map((r) => [r.run, r.state]));
  const runSuspended = new Map(runs.map((r) => [r.run, Boolean(r.userWaitSuspended)]));
  for (const b of listBindings(st)) {
    if (b.turn || b.userWaitSuspended) continue;
    if (bindingWaits(b, (run) => runStates.get(run) ?? null, (run) => runSuspended.get(run) ?? false)) continue;
    const open = bindingOpenDecisions(decisions, b);
    if (!open.length) continue;
    const earliest = open.reduce((best, d) => {
      const t = Date.parse(d.at ?? "");
      if (!Number.isFinite(t)) return best;
      return !best || t < best.t ? { d, t } : best;
    }, null);
    if (!earliest || now - earliest.t < thresholdMs) continue;
    const uws = {
      at: new Date(now).toISOString(),
      since: new Date(earliest.t).toISOString(),
      reason: "decision",
      decisionId: earliest.d.id,
      thresholdMinutes: nb.waitMinutes,
    };
    editBinding(st, b.issue, (cur, raw) => {
      if (!raw || cur.turn || cur.userWaitSuspended) return null;
      cur.userWaitSuspended = uws;
      return cur;
    }, now);
    st.events.append({ kind: "non-blocking.suspend", issue: b.issue, pr: b.pr ?? null, decision: earliest.d.id, thresholdMinutes: nb.waitMinutes }, now);
    out.suspendedBindings.push(b.issue);
  }

  return out;
}
