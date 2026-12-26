// Upgrade on restart, the engine state (docs/architecture-v3 section 18): no migrate command. The engine's first v3
// tick upgrades the state directory once (state.json records the version) and the supervisor reports what changed.
import path from "node:path";
import { DECISION_KINDS, dismissDecisions } from "./decisions.mjs";
import { beginTurn, bindAgent, editBinding, readBinding } from "./implementers.mjs";
import { listRuns, OWNING_STATES, TERMINAL_STATES, updateRun } from "./runs.mjs";
import { stateOf } from "./state/index.mjs";
import { assertStateMigrated, assertStateVersion, formatIncompatibleStateError, INCOMPATIBLE_STATE_VERSION, STATE_NEEDS_MIGRATION, STATE_VERSION } from "./state/version.mjs";

export { STATE_VERSION, assertStateVersion, assertStateMigrated, INCOMPATIBLE_STATE_VERSION, STATE_NEEDS_MIGRATION };

// The newest version a state gets without apm-flow migrate (version 5 renamed a state: only migrate stamps it).
const UNMIGRATED_STAMP = 4;
const iso = (now) => new Date(now).toISOString();

// Upgrades the engine's state directory to STATE_VERSION. Refuses a recorded version above the supported one.
// Returns null when it already is; else the list of changes, which the "upgrade" event carries to the supervisor's watch.
// `migrated` is for apm-flow migrate, which has rewritten the live records of the state rename and stamps the version here.
export function upgradeState(dir, { now = Date.now(), maxVersion = STATE_VERSION, migrated = false } = {}) {
  if (typeof dir === "string") {
    assertStateVersion(dir, { maxVersion });
    if (!migrated) assertStateMigrated(dir);
  }
  const state = stateOf(dir);
  state.checkVersion?.();
  // A files backend passed as an object has the same live records as its directory path.
  if (!migrated && typeof dir !== "string" && typeof state.dir === "string") assertStateMigrated(state.dir);
  const checkRecorded = (recorded) => {
    if (recorded > maxVersion) {
      const err = new Error(formatIncompatibleStateError(typeof dir === "string" ? dir : (state.dir ?? "<memory>"), recorded, maxVersion));
      err.code = INCOMPATIBLE_STATE_VERSION;
      err.recorded = recorded;
      err.supported = maxVersion;
      throw err;
    }
  };
  // Without apm-flow migrate, the stamp stops at the last version that needs no rewrite of live records. An older state
  // that no live record ties to the old state name runs on at that version, with a warning (stateVersionWarning).
  // A directory with no version record is new (assertStateMigrated refused one with live old-state records): it starts current.
  const target = migrated || !state.doc("version").get() ? STATE_VERSION : UNMIGRATED_STAMP;
  const initial = state.doc("version").get()?.v ?? 0;
  checkRecorded(initial);
  if (initial >= target) return null;

  return state.lock("version", () => {
    const recorded = state.doc("version").get()?.v ?? 0;
    checkRecorded(recorded);
    if (recorded >= target) return null;

    // Settle day-partitioned runs and events before stamping the current version.
    state.events.migrate();

    const changes = [];
    if (recorded < 3) {
      const all = listRuns(state);

      // The lander is gone: a lander run nobody routed yet is closed as routed (an unfinished one is cancelled), so v3
      // routing never looks at a role it no longer has. A routed one is history and stays.
      for (const r of all.filter((x) => x.role === "lander" && !x.routed)) {
        const end = !TERMINAL_STATES.includes(r.state);
        updateRun(state, r.run, { ...(end ? { state: "cancelled", note: "lander removed in v3" } : {}), routed: { at: iso(now), next: "none", by: "upgrade" } }, now);
        changes.push(`${end ? "cancelled" : "closed"} lander run ${r.run} (${r.state})`);
      }

      // v2 approval waits are gone: such a run goes back to the queue.
      for (const r of all.filter((x) => x.state === "awaiting_approval")) {
        updateRun(state, r.run, { state: "queued", note: "approval gate removed in v3" }, now);
        changes.push(`run ${r.run} back to queued (was awaiting_approval)`);
      }

      // An issue with an open implementer run and no binding gets one from its newest run: that run becomes the binding's
      // current turn, so a suspended run resumes in place once its quota is back.
      const byIssue = new Map();
      for (const r of all.filter((x) => x.role === "implementer" && x.ref?.issue && OWNING_STATES.includes(x.state))) byIssue.set(r.ref.issue, r);
      for (const [issue, r] of byIssue) {
        if (readBinding(state, issue)) continue;
        const agent = r.backend?.agentId ? r.backend : null;
        if (agent) bindAgent(state, issue, { agent, provider: r.provider, model: r.model, thinking: r.thinking, worktree: r.cwd ?? r.backend?.cwd ?? null, worktreeKey: r.worktreeKey ?? null, pr: r.ref.pr ?? null }, "upgrade", now);
        beginTurn(state, issue, { run: r.run, kind: r.ref.pr ? "revise" : "implement", pr: r.ref.pr ?? null }, now);
        editBinding(state, issue, (b) => ({ ...b, since: r.times?.admitted ?? b.since }), now);
        // The v2 profile-mismatch pause has no meaning in v3: the run waits for its own provider only.
        if (r.suspension?.profileMismatch || r.suspension?.decisionId) {
          const { profileMismatch: _p, decisionId: _d, substate: _s, ...suspension } = r.suspension;
          updateRun(state, r.run, { suspension, note: `queued: quota on ${suspension.pool}`, queueReason: r.queueReason ? { ...r.queueReason, substate: "queued: quota" } : null }, now);
        }
        changes.push(`bound #${issue} to run ${r.run} (${r.state}${agent ? `, agent ${agent.agentId}` : ", no agent"})`);
      }

      // Decisions of removed kinds: the v3 engine opens its own again where something is still stuck.
      const gone = dismissDecisions(state, (d) => !DECISION_KINDS.includes(d.kind), "decision kind removed in v3", now);
      if (gone.length) changes.push(`dismissed ${gone.length} open decision(s) of removed kinds: ${gone.join(", ")}`);

      const mergeLock = state.doc("merge-lock");
      if (mergeLock.get()) {
        mergeLock.delete();
        changes.push("removed merge-lock.json (the engine merges)");
      }

      // What loading the config removed from the profiles (config/upgrade.mjs) before this first tick.
      for (const p of state.events.read().filter((e) => e.type === "profile.upgrade")) {
        const where = path.basename(p.file ?? "");
        changes.push(p.error ? `${where}: ${p.error}` : `${where}: removed ${(p.removed ?? []).join(", ")}`);
      }
    }

    state.doc("version").set({ v: target, at: iso(now), changes });
    state.events.append({ kind: "upgrade", to: target, changes }, now);
    return changes;
  });
}
