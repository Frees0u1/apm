// What a run leaves in its worktree once it is over: its outbox folder (`.apm/outbox/<run>/`) and, in a worktree that was
// there before the run, the backup of the user's files that confinement replaced. The outbox goes when no run can read it
// any more. The backup goes when every file in it equals the worktree file (backups.mjs), or after `state.keepDays`
// (the daily retention). Spec: workflow/spec/engine.md, "Leftovers".
import { ignore } from "../../../shared/ignore.mjs";
import { removeRestoredBackup } from "./backups.mjs";
import { holdsCheckout } from "./checkouts.mjs";
import { removeOutbox } from "./delivery.mjs";
import { listRuns, TERMINAL_STATES, updateRun } from "./runs.mjs";
import { stateOf } from "./state/index.mjs";

// The sweep reads runs that ended within this window: the engine packs older ones into the run archive (2 UTC days), and
// marking one would move it out of the archive and make it look recently updated.
const SWEEP_WINDOW_MS = 2 * 24 * 60 * 60_000;
const endedAt = (r) => Date.parse(r.times?.ended ?? r.times?.updated ?? r.times?.admitted ?? "");

// Removes the outbox of run `r` and, when it is safe, its backup. Never throws.
function removeRunLeftovers(r) {
  if (!r?.cwd || !r.run) return;
  removeOutbox(r);
  removeRestoredBackup(r.cwd, r.run);
}

// Sweeps every run that is over, ended recently, and is no longer revivable (the rule of pruneCheckouts), once: the run
// record gets a `leftovers` mark. One run that fails does not stop the others. Returns the swept run ids.
export function pruneRunLeftovers(engine) {
  const st = stateOf(engine.dir);
  const now = engine.now();
  const swept = [];
  for (const r of listRuns(st)) {
    if (!TERMINAL_STATES.includes(r.state) || !r.cwd || r.leftovers || holdsCheckout(r, now)) continue;
    if (!(now - endedAt(r) <= SWEEP_WINDOW_MS)) continue;
    try {
      removeRunLeftovers(r);
      updateRun(st, r.run, { leftovers: new Date(now).toISOString() }, now);
      swept.push(r.run);
    } catch (e) {
      ignore("a run that cannot be swept is tried again on the next tick", e);
    }
  }
  return swept;
}
