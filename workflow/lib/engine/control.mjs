// The maintainer's run controls (the board's run sheet, `apm-flow engine cancel|retry`): cancel a live run, retry an
// ended one. Both are recorded in events.jsonl with who asked. The engine applies a retry at its next tick: the job
// goes into the durable queue (tick.mjs), where admit() decides when it starts.
import { ACTIVE_STATES, hasHandle, readRun, transition, updateRun } from "./runs.mjs";
import { appendEvent } from "./store.mjs";
import { enqueueJobs } from "./tick.mjs";

// The states a retry starts again from: the run ended without a result the engine could route.
export const RETRYABLE = ["failed", "lost", "no_report", "cancelled"];

// Cancels a run that still works (queued, starting, running, waiting): its agent is archived on the backend (when it
// has one), then the run becomes `cancelled`. An ended, reported or published run is not cancelled, since that would
// drop its report before routing. An archive failure is noted on the run, never a reason to leave it running.
export async function cancelRun(engine, run, { by, backend = null }) {
  const r = readRun(engine.dir, run);
  if (!r) throw Object.assign(new Error(`no run ${run}`), { code: "NO_RUN" });
  if (!ACTIVE_STATES.includes(r.state)) throw Object.assign(new Error(`run ${run} is ${r.state}; only a ${ACTIVE_STATES.join(", ")} run can be cancelled`), { code: "ENDED" });
  let note = `cancelled by ${by}`;
  if (backend && hasHandle(r.backend)) {
    try {
      await backend.archive(r.backend);
    } catch (e) {
      note += ` (archiving its agent failed: ${String(e?.message || e).split("\n")[0]})`;
    }
  }
  const now = engine.now();
  const next = transition(engine.dir, run, "cancelled", { note, routed: { at: new Date(now).toISOString(), next: "none", by } }, now);
  appendEvent(engine.dir, { kind: "run.cancel", run, by }, now);
  return next;
}

// Queues the next attempt of a run that ended without a routable result. Returns the queued job.
export function retryRun(dir, run, { by, now = Date.now() }) {
  const r = readRun(dir, run);
  if (!r) throw Object.assign(new Error(`no run ${run}`), { code: "NO_RUN" });
  if (!RETRYABLE.includes(r.state)) throw Object.assign(new Error(`run ${run} is ${r.state}; only a ${RETRYABLE.join(", ")} run can be retried`), { code: "NOT_RETRYABLE" });
  const handoffFrom = r.backend?.agentId ? { kind: r.backend.kind, agentId: r.backend.agentId, run: r.run } : null;
  const job = { role: r.role, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, phase: r.phase, attempt: (r.attempt ?? 1) + 1, cause: r.run, continuation: true, ...(handoffFrom ? { handoffFrom } : {}) };
  enqueueJobs(dir, [job], now);
  // Routed, so the engine's own retry budget does not queue it a second time.
  if (!r.routed) updateRun(dir, run, { routed: { at: new Date(now).toISOString(), next: "retry", by } }, now);
  appendEvent(dir, { kind: "run.retry", run, by, attempt: job.attempt }, now);
  return job;
}
