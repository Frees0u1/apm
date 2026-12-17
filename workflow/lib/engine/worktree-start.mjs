// What the engine does at the start of an implementer session about the worktree it runs in (the launcher chose it,
// worktrees.mjs found it): keep the choice on the create intent, record a reused folder, stall when the primary checkout
// holds the issue branch.
import { requeueTurn, stallBinding } from "./implementers.mjs";
import { transition } from "./runs.mjs";
import { engineState } from "./state/index.mjs";
import { reusedEvent } from "./worktrees.mjs";

// The worktree the first create attempt chose, kept on the create intent: a retried create (a lost reply, a restart)
// sends the same source with the same idempotency key even when the folders git lists have changed meanwhile.
export const worktreeIntent = (built) => (built.worktree ? { worktree: { key: built.worktreeKey ?? null, spec: built.worktree } } : {});

// The `worktree.reused` event, once the agent is created in a folder that was there before.
export function recordReused(engine, run, built) {
  if (built.reused) engineState(engine).events.append({ kind: "worktree.reused", issue: run.ref?.issue ?? null, run: run.run, ...reusedEvent(built.reused) }, engine.now());
}

// The primary checkout holds the issue branch, so no agent starts. The run is cancelled, the turn's events go back to the
// inbox (no recovery is counted: no session was lost) and the issue stalls with the fix until the maintainer answers.
export function stallBlockedStart(engine, run, reason) {
  const at = engine.now();
  const ended = transition(engineState(engine), run.run, "cancelled", { note: `waiting for the maintainer: ${reason}`, routed: { at: new Date(at).toISOString(), next: "stall", by: "engine" } }, at);
  requeueTurn(engine.state, ended, reason, at, { countRecovery: false });
  stallBinding(engine.state, run.ref.issue, reason, at, { run: run.run, notStarted: true });
  return ended;
}
