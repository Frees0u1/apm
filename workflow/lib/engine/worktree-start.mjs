// What the engine does at the start of an implementer session about the worktree it runs in (the launcher chose it,
// worktrees.mjs found it): keep the choice on the create intent, record a reused folder, stall when the primary checkout
// holds the issue branch.
import { requeueTurn, stallBinding } from "./implementers.mjs";
import { transition, updateRun } from "./runs.mjs";
import { engineState } from "./state/index.mjs";
import { reusedEvent } from "./worktrees.mjs";

// The `worktree.reused` event, once the agent is created in a folder that was there before.
export function recordReused(engine, run, built) {
  if (built.reused) engineState(engine).events.append({ kind: "worktree.reused", issue: run.ref?.issue ?? null, run: run.run, ...reusedEvent(built.reused) }, engine.now());
}

// A new agent is about to be created (never for a turn the bound session takes). Returns { run, built }, or a cancelled
// run when the primary checkout holds the issue branch (stalled, no agent). Otherwise the worktree is pinned to the create
// intent together with what the folder holds, read now: a retried create (a lost reply, a restart) sends the same source
// under the same idempotency key whatever git lists by then, and its text and event do not read the folder again after the
// first attempt wrote to it. Not pinned earlier: a create that waited (the backend could not say whether the bound session
// lives) looks again when it finally runs.
export function pinWorktree(engine, run, built) {
  if (built.blocked) return { run: stallBlockedStart(engine, run, built.blocked), built };
  if (!built.worktree) return { run, built };
  const { job } = run.startIntent;
  const stored = run.startIntent.worktree ? run.startIntent : null;
  const next = engine.launcher.reuse?.(built, job, run, stored?.reused ?? null) ?? built;
  if (stored) return { run, built: next };
  const worktree = { key: built.worktreeKey ?? null, spec: built.worktree };
  const pinned = updateRun(engineState(engine), run.run, { startIntent: { ...run.startIntent, worktree, ...(next.reused ? { reused: next.reused } : {}) } }, engine.now());
  return { run: pinned, built: next };
}

// The primary checkout holds the issue branch, so no agent starts. The run is cancelled, the turn's events go back to the
// inbox (no recovery is counted: no session was lost) and the issue stalls with the fix until the maintainer answers.
function stallBlockedStart(engine, run, reason) {
  const at = engine.now();
  const ended = transition(engineState(engine), run.run, "cancelled", { note: `waiting for the maintainer: ${reason}`, routed: { at: new Date(at).toISOString(), next: "stall", by: "engine" } }, at);
  requeueTurn(engine.state, ended, reason, at, { countRecovery: false });
  stallBinding(engine.state, run.ref.issue, reason, at, { run: run.run, notStarted: true });
  return ended;
}
