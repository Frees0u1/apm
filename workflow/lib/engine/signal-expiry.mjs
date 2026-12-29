// The tick's signal clean-up: prune acked github/ready signals whose situation is gone, and expire the signals nobody
// acks (spec/engine.md, Signal queue, Expire).
import { engineState } from "./state/index.mjs";
import { readSession } from "../supervisor-session.mjs";
import { heldFilings } from "./filings.mjs";
import { pendingPermissions } from "./panel.mjs";
import { listBindings } from "./implementers.mjs";
import { isTerminal, listRuns } from "./runs.mjs";
import { expireSignals, permissionKey, pruneSignals } from "./signals.mjs";

// `current`: the signals this tick queued (their keys stay). Pruning needs a snapshot; expiry runs without one.
// Returns the dropped keys.
export function settleSignals(engine, snap, current, started) {
  const live = new Set(current.map((s) => s.key));
  const now = engine.now();
  const pruned = snap ? pruneSignals(engineState(engine), {
    live, before: started, kinds: engine.gh ? ["github", "ready"] : ["ready"],
    openIssues: Array.isArray(snap.issues) ? new Set(snap.issues.map(i => i.number)) : null,
    openPrs: Array.isArray(snap.prs) ? new Set(snap.prs.map(p => p.number)) : null,
    maxAgeMs: (engine.config?.state?.keepDays ?? 30) * 86_400_000, now,
  }) : [];
  const runs = listRuns(engineState(engine));
  const waiting = new Set(pendingPermissions(runs, readSession(engine.dir), listBindings(engineState(engine)), heldFilings(engineState(engine))).map((p) => permissionKey(p.run, p.request)));
  const settled = (s) => {
    if (s.kind === "permission") return !waiting.has(s.key);
    if (s.kind !== "run") return false;
    const r = runs.find((x) => x.run === s.key.split(":")[1]);
    return !r || isTerminal(r);
  };
  return [...pruned, ...expireSignals(engineState(engine), { live, before: started, now, settled })];
}
