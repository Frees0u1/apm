// The run registry (docs/architecture-v2/03 section 3.2, spec: workflow/spec/engine.md). One record per run, keyed by
// run id and owned by the repository: several runs of one role on one issue coexist, a claim moves nothing, and every
// run ends in an explicit state (published, recorded, failed, lost, no_report, cancelled), never silently.
//
// State machine:
//   queued    admitted (admit() passed), waiting for the launcher
//   starting  the launcher called the backend
//   running   the backend confirmed the run
//   waiting   running, but blocked on a permission request or a question
//   ended     the turn completed or the process exited; the report is being collected
//   reported  a valid report was found (structured output, last turn, outbox or a comment)
//   published the report is on GitHub and its labels are synced
//   recorded  routing was applied
//   terminal: failed (start error), lost (backend gone, no end), no_report (none after every fallback), cancelled
import path from "node:path";
import fs from "node:fs";
import { appendEvent, fileKey, locked, newId, readJson, readRecords, RUNS, writeJson } from "./store.mjs";

export const RUN_STATES = ["queued", "starting", "running", "waiting", "ended", "reported", "published", "recorded", "failed", "lost", "no_report", "cancelled"];
export const ACTIVE_STATES = ["queued", "starting", "running", "waiting"];
export const TERMINAL_STATES = ["recorded", "failed", "lost", "no_report", "cancelled"];
// States whose report still has to reach routing (the engine collects, publishes and routes them).
export const OPEN_STATES = ["ended", "reported", "published"];

// from -> allowed next states. Every state may be cancelled until terminal; lost is reachable from any live state.
export const TRANSITIONS = {
  queued: ["starting", "failed", "cancelled"],
  starting: ["running", "waiting", "ended", "failed", "lost", "cancelled"],
  running: ["waiting", "ended", "lost", "cancelled"],
  waiting: ["running", "ended", "lost", "cancelled"],
  // ended -> running: the engine re-asked the agent for its report (send), which starts a new turn.
  ended: ["reported", "no_report", "running", "cancelled"],
  reported: ["published", "recorded", "cancelled"],
  published: ["recorded"],
  recorded: [],
  failed: [],
  lost: [],
  no_report: [],
  cancelled: [],
};

export const ROLE_PHASE = { implementer: "implement", lander: "land", verifier: "verify", planner: "plan", reviewer: "review", setup: "setup", deployer: "deploy" };
export const RUN_ROLES = Object.keys(ROLE_PHASE);
const TIME_OF = { queued: "admitted", starting: "starting", running: "started", ended: "ended", reported: "reported", published: "published", recorded: "recorded", failed: "ended", lost: "ended", no_report: "ended", cancelled: "ended" };
const RUN_ID = /^[\w.:-]{1,64}$/;
const RUN_MUTEX = (run) => `runs.${fileKey(run)}.lock`;

export const canTransition = (from, to) => Boolean(TRANSITIONS[from]?.includes(to));
export const isActive = (r) => ACTIVE_STATES.includes(r?.state);
export const isTerminal = (r) => TERMINAL_STATES.includes(r?.state);

const runFile = (dir, run) => path.join(dir, RUNS, `${fileKey(run)}.json`);

// The ledger key a run's agents.md line uses: `#<issue>`, else `PR #<pr>`, else the role's own (setup).
export const refOf = (r) => (r.ref?.issue ? `#${r.ref.issue}` : r.ref?.pr ? `PR #${r.ref.pr}` : "setup");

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
    ref: { issue: fields.issue ?? null, pr: fields.pr ?? null },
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
    config: fields.config ?? null,
    times: { admitted: at, starting: null, started: null, ended: null, reported: null, published: null, recorded: null, updated: at },
    note: null,
    result: null,
    delivery: null,
  };
}

export const readRun = (dir, run) => readJson(runFile(dir, run), null);

// Every run, oldest first. filter: { state, states, role, issue, pr, active }.
export function listRuns(dir, filter = {}) {
  return readRecords(dir, RUNS)
    .filter((r) => r.v === 2 && r.run)
    .filter((r) => (filter.state ? r.state === filter.state : true))
    .filter((r) => (filter.states ? filter.states.includes(r.state) : true))
    .filter((r) => (filter.role ? r.role === filter.role : true))
    .filter((r) => (filter.issue ? r.ref?.issue === filter.issue : true))
    .filter((r) => (filter.pr ? r.ref?.pr === filter.pr : true))
    .filter((r) => (filter.active ? isActive(r) : true))
    .sort((a, b) => String(a.times?.admitted).localeCompare(String(b.times?.admitted)) || a.run.localeCompare(b.run));
}

// The newest run of a role on an issue or PR (by attempt, then admission time): routing looks at this one only.
export function latestRun(dir, { role, issue = null, pr = null }) {
  const all = listRuns(dir, { role }).filter((r) => (issue ? r.ref?.issue === issue : r.ref?.pr === pr));
  return all.sort((a, b) => (a.attempt ?? 1) - (b.attempt ?? 1) || String(a.times?.admitted).localeCompare(String(b.times?.admitted))).at(-1) ?? null;
}

// Writes a new run (refuses an existing id) and logs it.
export function createRun(dir, record, now = Date.now()) {
  return locked(dir, RUN_MUTEX(record.run), () => {
    const file = runFile(dir, record.run);
    if (fs.existsSync(file)) throw Object.assign(new Error(`run ${record.run} already exists`), { code: "EXISTS" });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJson(file, record);
    appendEvent(dir, { kind: "run", run: record.run, from: null, to: record.state, role: record.role, ref: record.ref }, now);
    return record;
  });
}

// Moves a run to `to`, merging `patch` (shallow; times merge by key). Throws on an unknown run or a transition the state
// machine does not allow. A transition to the state the run is already in only applies the patch.
// A run with no backend handle cannot become running or waiting (03 3.2: fixes pid-less verifiers).
export function transition(dir, run, to, patch = {}, now = Date.now()) {
  if (!RUN_STATES.includes(to)) throw new Error(`unknown run state ${to}`);
  return locked(dir, RUN_MUTEX(run), () => {
    const cur = readRun(dir, run);
    if (!cur) throw Object.assign(new Error(`no run ${run}`), { code: "NO_RUN" });
    if (cur.state !== to && !canTransition(cur.state, to)) throw Object.assign(new Error(`run ${run}: ${cur.state} -> ${to} is not allowed`), { code: "BAD_TRANSITION" });
    const next = { ...cur, ...patch, times: { ...cur.times, ...(patch.times || {}) } };
    next.state = to;
    if (["running", "waiting"].includes(to) && !hasHandle(next.backend)) throw Object.assign(new Error(`run ${run}: no backend handle, cannot be ${to}`), { code: "NO_HANDLE" });
    const at = new Date(now).toISOString();
    if (cur.state !== to && TIME_OF[to] && !next.times[TIME_OF[to]]) next.times[TIME_OF[to]] = at;
    next.times.updated = at;
    writeJson(runFile(dir, run), next);
    if (cur.state !== to) appendEvent(dir, { kind: "run", run, from: cur.state, to, role: cur.role, ref: cur.ref, ...(patch.note ? { note: patch.note } : {}) }, now);
    return next;
  });
}

// Changes fields without a state change (e.g. the backend handle once known). Logged as kind "run.update".
export function updateRun(dir, run, patch, now = Date.now()) {
  return locked(dir, RUN_MUTEX(run), () => {
    const cur = readRun(dir, run);
    if (!cur) throw Object.assign(new Error(`no run ${run}`), { code: "NO_RUN" });
    const next = { ...cur, ...patch, times: { ...cur.times, ...(patch.times || {}), updated: new Date(now).toISOString() } };
    writeJson(runFile(dir, run), next);
    appendEvent(dir, { kind: "run.update", run, fields: Object.keys(patch) }, now);
    return next;
  });
}

export const hasHandle = (b) => Boolean(b && b.kind && (b.agentId || b.pid || b.kind === "memory" || b.kind === "host"));

// Active runs per role, the capacity count admit() uses.
export function activeByRole(runs) {
  const out = {};
  for (const r of runs) if (isActive(r)) out[r.role] = (out[r.role] || 0) + 1;
  return out;
}

// ---- Ledger view: agents.md as a rendered view of the registry, for the board and older readers. ----

const LEDGER_STATUS = { queued: ["running", "report"], starting: ["running", "report"], running: ["running", "report"], waiting: ["running", "report"], ended: ["running", "report"], lost: ["lost", "retry"], no_report: ["stuck", "maintainer"], failed: ["failed", "retry"], cancelled: ["cancelled", "none"] };

const MISS_STATUS = { invalid: ["invalid", "resend"], stuck: ["stuck", "maintainer"] };

// A run whose worker posts its own report (legacy delivery: the process backend) is not done until `report parse
// --record` confirms the comment: the engine keeps it `ended` (a report found only in the log may never have been
// posted) and its line stays a running line with its pid, so `status` and the wake-up still list it under "Ended
// without a recorded report".
export const awaitsRecord = (r) => Boolean(r?.delivery?.legacy) && r.state === "ended";

// The agents.md entry for a run ({ref, role, status, next, id, provider, run, pid}), the shape recordLine() takes.
// A run with a recorded report shows the report's status and next; one whose report was missed (report parse --record
// of an invalid or missing report) shows the miss (invalid -> resend, stuck -> maintainer).
export function ledgerEntry(r) {
  const pending = awaitsRecord(r);
  const [status, next] =
    r.result?.status && !pending ? [r.result.status, r.result.next]
    : r.delivery?.miss && ["ended", "no_report"].includes(r.state) ? MISS_STATUS[r.delivery.miss] || ["invalid", "resend"]
    : pending ? ["running", "report"]
    : LEDGER_STATUS[r.state] || ["running", "report"];
  const open = ACTIVE_STATES.includes(r.state) || r.state === "ended" || pending;
  return {
    ref: refOf(r), role: r.role, status, next,
    id: r.backend?.agentId ? String(r.backend.agentId).slice(0, 8) : r.agent ?? null,
    provider: r.provider || null,
    run: open || (r.delivery?.miss && r.state === "no_report") ? r.run : null,
    // The pid stays while the run is open: endedAgents() flags a running line whose pid is gone.
    pid: open && status === "running" ? r.backend?.pid ?? null : null,
  };
}
// The newest run per (ref, role), the one a ledger line shows.
export function ledgerRuns(runs) {
  const by = new Map();
  for (const r of runs) {
    const key = `${refOf(r)} ${r.role}`;
    const old = by.get(key);
    if (!old || (r.attempt ?? 1) > (old.attempt ?? 1) || ((r.attempt ?? 1) === (old.attempt ?? 1) && String(r.times?.admitted) >= String(old.times?.admitted))) by.set(key, r);
  }
  return [...by.values()];
}
