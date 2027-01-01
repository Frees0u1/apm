// The snapshot refresh policy (workflow/spec/engine.md, "Snapshot refresh policy"): how long a tick may reuse the cached
// snapshot.json instead of reading GitHub again. The engine host sends a mode for each tick in APM_SNAPSHOT_MODE:
//   webhook      the repository has verified webhook deliveries that work: a change on GitHub forces a refresh, so an idle
//                repository may reuse its snapshot for a long time
//   no-webhook   no verified delivery, or the webhook needs repair: nothing tells the engine about a change
//   forced       a delivery, a signal, a board action or a recheck asks for a fresh read
// The policy decides before the read (`decide`) and records what happened after the tick (`settle`); the record is
// `snapshotPolicy` in engine.json. The decision and the record are pure, so tests drive them with a fake clock.
import { ACTIVE_STATES } from "./runs.mjs";
import { listBindings, refusedEntries } from "./implementers.mjs";
import { readQueue } from "./store.mjs";
import { readMergeQueue } from "./merge-queue.mjs";
import { listWaits } from "./waits.mjs";
import { openDecisions } from "./decisions.mjs";
import { stateOf } from "./state/index.mjs";

export const SNAPSHOT_MODE_ENV = "APM_SNAPSHOT_MODE";
export const SNAPSHOT_MODES = ["webhook", "no-webhook", "forced"];
export const POLICY_VERSION = 1;
// With verified deliveries an active repository reuses the snapshot for this long, and an idle one starts here.
export const WEBHOOK_BASE_SECONDS = 600;
export const DEFAULT_WEBHOOK_IDLE_MAX_SECONDS = 3600;
export const DEFAULT_NO_WEBHOOK_IDLE_MAX_SECONDS = 600;

// The mode in the environment, or null when it is missing or not one of the modes (an older host sends none).
export const modeFromEnv = (env = process.env) => (SNAPSHOT_MODES.includes(env?.[SNAPSHOT_MODE_ENV]) ? env[SNAPSHOT_MODE_ENV] : null);

// What counts as activity: a live or queued run, a turn admission refused, a PR in the merge queue, a recorded wait and an
// open decision. Counts, read from the state now (the index only: no run folder is opened).
export function readActivity(where) {
  const state = stateOf(where);
  const runs = state.runs.indexed();
  return {
    runs: runs.filter((r) => ACTIVE_STATES.includes(r.state)).length,
    queued: readQueue(state).length + refusedEntries(listBindings(state)).length,
    mergeQueue: readMergeQueue(state)?.prs?.length ?? 0,
    waits: listWaits(null, state, { runs }).length,
    decisions: openDecisions(state).length,
  };
}
export const isActive = (activity) => Object.values(activity ?? {}).some((n) => n > 0);

const capsOf = (config) => ({
  webhook: config?.engine?.snapshotIdleWebhookMaxSeconds ?? DEFAULT_WEBHOOK_IDLE_MAX_SECONDS,
  noWebhook: config?.engine?.snapshotIdleNoWebhookMaxSeconds ?? DEFAULT_NO_WEBHOOK_IDLE_MAX_SECONDS,
});
// Where an idle back-off starts: 600 s with verified deliveries, the tick interval without.
const startOf = (mode, intervalSeconds) => (mode === "webhook" ? WEBHOOK_BASE_SECONDS : intervalSeconds);
// The stored back-off step when it belongs to this mode and this record version, else null (the back-off restarts).
const stepOf = (prev, mode) => (prev?.v === POLICY_VERSION && prev.mode === mode && Number.isFinite(prev.stepSec) && prev.stepSec > 0 ? prev.stepSec : null);

// The decision before the read: { mode, reason, maxAgeSec, stepSec }. maxAgeSec 0 means read GitHub now.
//   reason "active"  the repository has activity
//   reason "idle"    no activity: the back-off applies (the lower of the step and the configured cap)
//   reason "forced"  the host asks for a fresh read
// `prev` is the snapshotPolicy record of the last tick. A lower cap applies from the first interval.
export function decide({ mode, active, prev = null, config = null, intervalSeconds = 30 }) {
  if (mode === "forced") return { mode, reason: "forced", maxAgeSec: 0, stepSec: null };
  const caps = capsOf(config);
  const cap = mode === "webhook" ? caps.webhook : caps.noWebhook;
  const start = startOf(mode, intervalSeconds);
  if (active) return { mode, reason: "active", maxAgeSec: mode === "webhook" ? Math.min(WEBHOOK_BASE_SECONDS, cap) : 0, stepSec: start };
  const step = stepOf(prev, mode) ?? start;
  return { mode, reason: "idle", maxAgeSec: Math.min(step, cap), stepSec: step };
}

// The record after the tick. `outcome` is what the read did: "refreshed", "cache", "failed" or "rate-limited". The step
// doubles (up to the cap) only after a successful routine idle refresh. It restarts after activity (before the read, or
// now), a forced refresh, a reconcile refresh inside the tick and a change of mode (decide). A cache hit, a failure and a
// rate-limited tick leave it where it is.
export function settle({ decision, outcome, activeAfter = false, reset = false, config = null, intervalSeconds = 30, now }) {
  const record = { v: POLICY_VERSION, mode: decision.mode, reason: decision.reason, maxAgeSec: decision.maxAgeSec, stepSec: decision.stepSec, at: new Date(now).toISOString() };
  if (decision.mode === "forced") return record;
  const caps = capsOf(config);
  const cap = decision.mode === "webhook" ? caps.webhook : caps.noWebhook;
  if (decision.reason === "active" || activeAfter || reset) return { ...record, stepSec: startOf(decision.mode, intervalSeconds) };
  if (outcome === "refreshed") return { ...record, stepSec: Math.min(decision.stepSec * 2, cap) };
  return record;
}

// The record of a tick without a mode (an older host, a hand-run tick) that reads GitHub: what the flags asked for.
export function fixedRecord({ maxAgeMs, now }) {
  const at = new Date(now).toISOString();
  return maxAgeMs > 0
    ? { v: POLICY_VERSION, mode: null, reason: "fixed", maxAgeSec: maxAgeMs / 1000, stepSec: null, at }
    : { v: POLICY_VERSION, mode: null, reason: "fresh", maxAgeSec: 0, stepSec: null, at };
}

// Whole minutes or hours only when the limit is an exact multiple: the text never shows more than the engine applies.
const span = (sec) => {
  if (sec >= 7200 && sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec >= 120 && sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
};

// The status text of a record: "limit 60m (idle back-off, webhook)". Empty for a missing or unreadable record.
export function formatPolicy(p) {
  if (!p || p.v !== POLICY_VERSION) return "";
  const hook = p.mode === "webhook" ? "webhook" : "no webhook";
  const limit = p.maxAgeSec > 0 ? `limit ${span(p.maxAgeSec)}` : "read every tick";
  const why = {
    idle: `idle back-off, ${hook}`,
    active: `active, ${hook}`,
    forced: "forced refresh",
    fixed: "fixed by --snapshot-max-age",
    fresh: "read every tick",
  }[p.reason] ?? p.reason;
  return p.reason === "fresh" || p.reason === "forced" ? why : `${limit} (${why})`;
}
