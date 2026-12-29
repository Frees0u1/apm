// The run registry (spec: workflow/spec/engine.md). One record per run, keyed by
// run id and owned by the repository: several runs of one role on one issue coexist, a claim moves nothing, and every
// run ends in an explicit state (published, recorded, failed, lost, no_report, cancelled), never silently.
//
// State machine:
//   queued    admitted (admit() passed), waiting for the launcher
//   starting  the launcher called the backend
//   running   the backend confirmed the run
//   waiting   running, but blocked on a permission request or a question
//   suspended quota rejected a turn; the same run and agent resume when the pool is available
//   ended     the agent's turn completed; the report is being collected
//   reported  a valid report was found (last message, then the outbox file)
//   published the report is on GitHub and its labels are synced
//   recorded  routing was applied
//   terminal: failed (start error), lost (backend gone, no end), no_report (none after every fallback), cancelled
import { newId } from "./store.mjs";
import { stateOf } from "./state/index.mjs";

export const RUN_STATES = ["queued", "starting", "running", "waiting", "suspended", "ended", "reported", "published", "recorded", "failed", "lost", "no_report", "cancelled"];
export const ACTIVE_STATES = ["queued", "starting", "running", "waiting"];
export const TERMINAL_STATES = ["recorded", "failed", "lost", "no_report", "cancelled"];
// States whose report still has to reach routing (the engine collects, publishes and routes them).
export const OPEN_STATES = ["suspended", "ended", "reported", "published"];
export const OWNING_STATES = [...ACTIVE_STATES, "suspended"];
// A follow-up run keeps its target also while `ended`: collect may still re-ask it, which makes it `running` again.
export const ownsTarget = (r) => OWNING_STATES.includes(r?.state) || (r?.role === "follow-up" && r.state === "ended");

// from -> allowed next states. Every state may be cancelled until terminal; lost is reachable from any live state.
export const TRANSITIONS = {
  queued: ["starting", "failed", "cancelled"],
  starting: ["running", "waiting", "ended", "suspended", "failed", "lost", "cancelled"],
  running: ["waiting", "ended", "lost", "cancelled"],
  waiting: ["running", "ended", "lost", "cancelled"],
  // ended -> running: the engine re-asked the agent for its report (send), which starts a new turn.
  ended: ["reported", "no_report", "running", "suspended", "cancelled"],
  suspended: ["starting", "running", "lost", "cancelled"],
  // reported -> running: the publisher bounced a privacy-refused report back to the same session (publisher.mjs).
  reported: ["published", "recorded", "cancelled", "failed", "running"],
  published: ["recorded", "cancelled"],
  recorded: [],
  failed: ["suspended"],
  lost: [],
  no_report: ["suspended"],
  cancelled: [],
};

export const ROLE_PHASE = { implementer: "implement", verifier: "verify", planner: "plan", reviewer: "review", setup: "setup", "follow-up": "follow-up" };
export const RUN_ROLES = Object.keys(ROLE_PHASE);
const TIME_OF = { queued: "admitted", starting: "starting", running: "started", ended: "ended", reported: "reported", published: "published", recorded: "recorded", failed: "ended", lost: "ended", no_report: "ended", cancelled: "ended" };
const RUN_ID = /^[\w.:-]{1,64}$/;

export const canTransition = (from, to) => Boolean(TRANSITIONS[from]?.includes(to));
export const isActive = (r) => ACTIVE_STATES.includes(r?.state);
export const isTerminal = (r) => TERMINAL_STATES.includes(r?.state);

// A run's target as people read it: `#<issue>`, else `PR #<pr>`, else the follow-up's id, else the role's own (setup).
export function refOf(r) {
  if (r.ref?.issue) return `#${r.ref.issue}`;
  if (r.ref?.pr) return `PR #${r.ref.pr}`;
  return r.ref?.followUp ? `follow-up ${r.ref.followUp}` : "setup";
}

// A new record (not written). fields: repo, issue, pr, role, phase?, attempt?, provider, model, thinking, permission,
// startedBy, backend, config, run?.
export function newRun(fields, now = Date.now()) {
  const role = fields.role;
  if (!RUN_ROLES.includes(role)) throw new Error(`role is one of ${RUN_ROLES.join(", ")}`);
  const run = fields.run ?? newId();
  if (!RUN_ID.test(run)) throw new Error("run id: 1-64 letters, digits, . : _ -");
  const at = new Date(now).toISOString();
  return {
    v: 2,
    run,
    repo: fields.repo ?? null,
    ref: { issue: fields.issue ?? null, pr: fields.pr ?? null, ...(fields.followUp ? { followUp: fields.followUp } : {}) },
    role,
    phase: fields.phase ?? ROLE_PHASE[role],
    attempt: fields.attempt ?? 1,
    state: "queued",
    startedBy: fields.startedBy ?? { kind: "engine" },
    backend: fields.backend ?? null,
    provider: fields.provider ?? null,
    model: fields.model ?? null,
    thinking: fields.thinking ?? null,
    permission: fields.permission ?? null,
    profile: fields.profile ?? null,
    config: fields.config ?? null,
    times: { admitted: at, starting: null, started: null, ended: null, reported: null, published: null, recorded: null, updated: at },
    note: null,
    result: null,
    delivery: null,
  };
}

// The first argument is the engine state (or a directory, through the temporary stateOf seam).
export const readRun = (st, run) => stateOf(st).runs.get(run);

// Every run, oldest first. filter: { state, states, role, issue, pr, active }.
export const listRuns = (st, filter = {}) => stateOf(st).runs.list(filter);

// The indexed runs only (runs/active.json): live runs, unrouted runs, waiting runs, and runs pending quota reconciliation.
export const listIndexedRuns = (st) => stateOf(st).runs.indexed();

// The newest run of a role on an issue or PR (by attempt, then admission time): routing looks at this one only.
export function latestRun(st, { role, issue = null, pr = null }) {
  const all = listRuns(st, { role }).filter((r) => (issue ? r.ref?.issue === issue : r.ref?.pr === pr));
  return all.sort((a, b) => (a.attempt ?? 1) - (b.attempt ?? 1) || String(a.times?.admitted).localeCompare(String(b.times?.admitted))).at(-1) ?? null;
}

// Writes a new run (refuses an existing id) and logs it.
export function createRun(st, record, now = Date.now()) {
  const state = stateOf(st);
  return state.runLock(record.run, () => {
    state.runs.create(record);
    state.events.append({ kind: "run", run: record.run, from: null, to: record.state, role: record.role, ref: record.ref }, now);
    return record;
  });
}

// Moves a run to `to`, merging `patch` (shallow; times merge by key). Throws on an unknown run or a transition the state
// machine does not allow. A transition to the state the run is already in only applies the patch.
// A run with no backend handle cannot become running or waiting (this fixes pid-less verifiers).
export function transition(st, run, to, patch = {}, now = Date.now()) {
  if (!RUN_STATES.includes(to)) throw new Error(`unknown run state ${to}`);
  const state = stateOf(st);
  return state.runLock(run, () => {
    let cur = null;
    let closed = [];
    const next = state.runs.update(run, (r) => {
      cur = r;
      closed = [];
      if (r.state !== to && !canTransition(r.state, to)) throw Object.assign(new Error(`run ${run}: ${r.state} -> ${to} is not allowed`), { code: "BAD_TRANSITION" });
      const out = { ...r, ...patch, times: { ...r.times, ...(patch.times || {}) } };
      out.state = to;
      if (to !== "waiting" && !("waitReason" in patch)) delete out.waitReason;
      if (["running", "waiting"].includes(to) && !hasHandle(out.backend)) throw Object.assign(new Error(`run ${run}: no backend handle, cannot be ${to}`), { code: "NO_HANDLE" });
      const at = new Date(now).toISOString();
      if (r.state !== to && TIME_OF[to] && !out.times[TIME_OF[to]]) out.times[TIME_OF[to]] = at;
      out.times.updated = at;
      trackWait(r, out, now);
      closed = isTerminal(out) ? closeAsks(r, out, now) : [];
      return out;
    });
    if (cur.state !== to) state.events.append({ kind: "run", run, from: cur.state, to, role: cur.role, ref: cur.ref, ...(patch.note ? { note: patch.note } : {}) }, now);
    for (const c of closed) state.events.append({ kind: "permission.resolved", run, request: c.request, subject: c.subject, waitMs: c.waitMs, resolution: `run-${to}` }, now);
    return next;
  });
}

// Time spent in `waiting` is not work time: `times.waiting` marks the start of a wait and `waitedMs` adds up the waits
// that ended. The verifier timeout subtracts waitedMs (verifierTimeouts).
function trackWait(r, out, now) {
  if (r.state !== out.state && out.state === "waiting") out.times.waiting = out.times.updated;
  if (r.state === "waiting" && out.state !== "waiting") {
    const since = Date.parse(r.times?.waiting);
    if (Number.isFinite(since)) out.waitedMs = (r.waitedMs ?? 0) + Math.max(0, now - since);
    out.times.waiting = null;
  }
}

// A run that ends closes its open asks (pending and queued): nobody can answer them any more. Edits `out` and returns the
// closed requests, for the permission.resolved events.
function closeAsks(r, out, now) {
  const open = (v) => v === "pending" || v === "queued";
  const closed = Object.entries(r.permissions || {}).filter(([, v]) => open(v)).map(([id]) => {
    const askedAt = Date.parse(r.asks?.[id]?.at);
    return { request: id, subject: r.asks?.[id]?.subject ?? null, waitMs: Number.isFinite(askedAt) ? Math.max(0, now - askedAt) : null };
  });
  if (r.permissions) out.permissions = Object.fromEntries(Object.entries(r.permissions).filter(([, v]) => !open(v)));
  if (r.asks) out.asks = Object.fromEntries(Object.entries(r.asks).filter(([id]) => !closed.some((c) => c.request === id)));
  delete out.userWaitSuspended;
  return closed;
}

// Changes fields without a state change (e.g. the backend handle once known). Logged as kind "run.update".
// patch may be a function of the run as read inside the run's mutex (for a merge that must not lose a concurrent
// writer's change); it returns the patch, or null to write nothing.
export function updateRun(st, run, patchOrFn, now = Date.now()) {
  const state = stateOf(st);
  return state.runLock(run, () => {
    let patch = null;
    const next = state.runs.update(run, (cur) => {
      patch = typeof patchOrFn === "function" ? patchOrFn(cur) : patchOrFn;
      return patch ? { ...cur, ...patch, times: { ...cur.times, ...(patch.times || {}), updated: new Date(now).toISOString() } } : null;
    });
    if (patch) state.events.append({ kind: "run.update", run, fields: Object.keys(patch) }, now);
    return next;
  });
}

// A handle names an agent on its backend.
export const hasHandle = (b) => Boolean(b?.kind && b.agentId);

// `lostCause` of a run lost at quota resume because its agent or backend is gone (recovery.mjs lose): the one loss that
// gets an automatic fresh run (tick.mjs quotaRetryJob, reviews.mjs).
export const QUOTA_RESUME_GONE = "quota-resume-gone";

// A live run blocked on a tool permission request can resume on the backend as soon as the request is answered,
// without another admission check, so it keeps its role capacity slot while in `waiting`.
export function isPermissionWaiting(r) {
  if (r?.state !== "waiting" || !hasHandle(r.backend)) return false;
  if (r.waitReason === "permission") return true;
  if (r.waitReason != null) return false;
  if (Object.values(r.permissions || {}).some((v) => v === "pending")) return true;
  if (Object.keys(r.asks || {}).length > 0) return true;
  return typeof r.note === "string" && r.note.startsWith("permission:");
}

// A run holds a role capacity slot when it is active and not in a plain wait or user-wait suspension. A live run
// waiting on a permission answer keeps its slot until Non-blocking mode suspends it; other `waiting` runs and
// quota-suspended runs take no slot until they run again.
export const holdsSlot = (r) => isActive(r) && !r.userWaitSuspended && (r.state !== "waiting" || isPermissionWaiting(r));

// Runs per role in the active queue, the capacity count admit() uses (see holdsSlot).
export function activeByRole(runs) {
  const out = {};
  for (const r of runs) {
    // The one follow-up slot is held from admission until the report is read (`ended` and `suspended` included).
    if (r.role === "follow-up" ? ownsTarget(r) : holdsSlot(r)) out[r.role] = (out[r.role] || 0) + 1;
  }
  return out;
}
