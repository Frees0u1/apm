// Upgrade on restart, the engine state (docs/architecture-v3 section 18): no migrate command. The engine's first v3
// tick upgrades the state directory once (state.json records the version) and the overseer reports what changed.
import fs from "node:fs";
import path from "node:path";
import { DECISION_KINDS, dismissDecisions } from "./decisions.mjs";
import { beginTurn, bindAgent, editBinding, readBinding } from "./implementers.mjs";
import { filesState } from "./state/index.mjs";
import { listRuns, OWNING_STATES, TERMINAL_STATES, updateRun } from "./runs.mjs";
import { appendEvent, readEvents, readJson, writeJson } from "./store.mjs";

export const STATE_VERSION = 3;
export const STATE_FILE = "state.json";

const iso = (now) => new Date(now).toISOString();

// Upgrades the engine's state directory to v3. Returns null when it already is; else the list of changes, which the
// "upgrade" event carries to the overseer's watch (an `upgraded` fact for a day).
export function upgradeState(dir, { now = Date.now(), state = filesState(dir) } = {}) {
  const file = path.join(dir, STATE_FILE);
  if ((readJson(file, null)?.v ?? 0) >= STATE_VERSION) return null;
  const changes = [];
  const all = listRuns(dir);

  // The lander is gone: a lander run nobody routed yet is closed as routed (an unfinished one is cancelled), so v3
  // routing never looks at a role it no longer has. A routed one is history and stays.
  for (const r of all.filter((x) => x.role === "lander" && !x.routed)) {
    const end = !TERMINAL_STATES.includes(r.state);
    updateRun(dir, r.run, { ...(end ? { state: "cancelled", note: "lander removed in v3" } : {}), routed: { at: iso(now), next: "none", by: "upgrade" } }, now);
    changes.push(`${end ? "cancelled" : "closed"} lander run ${r.run} (${r.state})`);
  }

  // v2 approval waits are gone: such a run goes back to the queue.
  for (const r of all.filter((x) => x.state === "awaiting_approval")) {
    updateRun(dir, r.run, { state: "queued", note: "approval gate removed in v3" }, now);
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
      updateRun(dir, r.run, { suspension, note: `queued: quota on ${suspension.pool}`, queueReason: r.queueReason ? { ...r.queueReason, substate: "queued: quota" } : null }, now);
    }
    changes.push(`bound #${issue} to run ${r.run} (${r.state}${agent ? `, agent ${agent.agentId}` : ", no agent"})`);
  }

  // Decisions of removed kinds: the v3 engine opens its own again where something is still stuck.
  const gone = dismissDecisions(dir, (d) => !DECISION_KINDS.includes(d.kind), "decision kind removed in v3", now);
  if (gone.length) changes.push(`dismissed ${gone.length} open decision(s) of removed kinds: ${gone.join(", ")}`);

  const lock = path.join(dir, "merge-lock.json");
  if (fs.existsSync(lock)) {
    fs.rmSync(lock, { force: true });
    changes.push("removed merge-lock.json (the engine merges)");
  }

  // What loading the config removed from the profiles (config/upgrade.mjs) before this first tick.
  for (const p of readEvents(dir).filter((e) => e.type === "profile.upgrade")) {
    const where = path.basename(p.file ?? "");
    changes.push(p.error ? `${where}: ${p.error}` : `${where}: removed ${(p.removed ?? []).join(", ")}`);
  }

  writeJson(file, { v: STATE_VERSION, at: iso(now), changes });
  appendEvent(dir, { kind: "upgrade", to: STATE_VERSION, changes }, now);
  return changes;
}
