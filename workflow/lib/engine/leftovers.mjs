// What a run leaves in its worktree once it is over: its outbox folder (`.apm/outbox/<run>/`) and, in a worktree that was
// there before the run, the backup of the user's files that confinement replaced. The outbox goes when no run can read it
// any more. The backup goes when every file in it equals the worktree file (backups.mjs), or after `state.keepDays`
// (the daily retention). Spec: workflow/spec/engine.md, "Leftovers".
import { removeRestoredBackup } from "./backups.mjs";
import { holdsCheckout } from "./checkouts.mjs";
import { removeOutbox } from "./delivery.mjs";
import { listRuns, TERMINAL_STATES, updateRun } from "./runs.mjs";
import { stateOf } from "./state/index.mjs";

// Removes the outbox of run `r` and, when it is safe, its backup. Never throws.
export function removeRunLeftovers(r) {
  if (!r?.cwd || !r.run) return;
  removeOutbox(r);
  removeRestoredBackup(r.cwd, r.run);
}

// Sweeps every run that is over and no longer revivable (the rule of pruneCheckouts), once: the run record gets a
// `leftovers` mark. Returns the swept run ids.
export function pruneRunLeftovers(engine) {
  const st = stateOf(engine.dir);
  const now = engine.now();
  const swept = [];
  for (const r of listRuns(st)) {
    if (!TERMINAL_STATES.includes(r.state) || !r.cwd || r.leftovers || holdsCheckout(r, now)) continue;
    removeRunLeftovers(r);
    updateRun(st, r.run, { leftovers: new Date(now).toISOString() }, now);
    swept.push(r.run);
  }
  return swept;
}
