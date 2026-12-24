// The launcher backend interface. The engine core never imports Paseo: a backend is an
// object with these methods. Paseo is the only backend implemented; the in-memory fake (backends/memory.mjs)
// stands in for it in tests. Any other backend (a detached CLI process, a subagent inside another host) implements
// this interface and nothing else: the engine does not change for it.
//
//   kind                     "paseo" | "memory" | the name of another backend
//   create(spec)             -> { kind, agentId, workspaceId?, cwd? } the handle (cwd: the agent's worktree, where the
//                               engine reads the outbox, delivery.mjs). spec: { run, title, cwd, worktree?,
//                               worktreeKey? (worktree.mode "existing", path: a folder that already holds the branch:
//                               start there, request no checkout), provider, model, thinking, mode, prompt, attachments?, outputSchema?,
//                               labels, metadata, idempotencyKey, project? } (idempotencyKey = run id: a retried create returns the same agent;
//                               project: { name, root }, the repository's agents project: a role's own checkout (planner, reviewer,
//                               verifier) is attached to it as a workspace, and the implementer's new or existing worktree is made
//                               in it; the backend never registers the checkout as a project of its own.
//                               primaryProject: true, set for the supervisor: `cwd` (the repository root) is attached as a
//                               directory workspace of the project that already has it as its root, never one made here)
//                               preConfine?: a callback the backend MUST invoke with the agent's worktree directory
//                               BEFORE the agent starts (the engine passes it on every create; a backend that makes
//                               the worktree calls it with the directory it just created, a backend that does not
//                               calls it with spec.cwd). The callback writes the role's confinement settings into the
//                               worktree so the agent's first turn is already confined; a backend that starts the
//                               agent first leaves the first turn unconfined. It returns the provider's create options
//                               (Paseo providerOptions, or null) which the backend passes to the agent it creates.
//   list({ labels, runs })   -> [{ handle, labels, status, pendingPermissions, archived }], every agent carrying the
//                               labels (Paseo: agents.list by label over the engine's own daemon connection).
//                               status: "initializing" | "running" | "idle" | "error" | "closed"
//   status(handle)           -> one agent in list()'s shape, or null when the backend has no such agent
//   lastTurn(handle)         -> { id?, text, at } | null, the final assistant turn (the first report source)
//   skillsLoaded(handle, { since, skillsDirs, provider? }) -> { skills: [{ name, via, at }], truncated } | null
//                               (optional; the skills the run loaded since `since`, or null when the provider's skill-load
//                               format is unsupported or unobservable)
//   send(handle, text, opts?) -> continues the agent with a message (re-ask for a report, supervisor briefs)
//   respondToPermission(handle, requestId, response)
//                            -> answers a pending permission request ({ behavior: "allow" | "deny", message? })
//   archive(handle)          -> archives the agent (after published; never autoArchive)
//   cancel?(handle)          -> optional: stops a running agent's turn (Paseo: DaemonClient.cancelAgent). The cleanup of a
//                               finished issue cancels a running or initializing agent before it archives it.
//   archiveWorkspace?(id)    -> optional: archives a workspace (Paseo keeps a worktree with uncommitted changes).
//   listWorkspaces?()        -> optional: every workspace as [{ id, directory, projectId }]; fails rather than return a
//                               cut-off list. With listProjects, deleteProject and archiveWorkspace it lets the cleanup
//                               of issue N find what lies inside N's paths (its worktrees, its run checkouts, its
//                               agents' working directories) and remove it.
//   listProjects?()          -> optional: every project as [{ id, path }].
//   ensureProject?({ name, root }) -> optional: the id of the project backed by directory `root`, made (and named) when it
//                               does not exist. Needed for a spec with `project`; create refuses one without it.
//   deleteProject?(projectId) -> optional: deletes a project and its workspaces (Paseo: DaemonClient.removeProject). Only
//                               called after the git worktree at the project's path is removed or gone. A backend that
//                               lacks any of these methods skips that step.
//   forkContext?(handle)     -> optional: returns a handoff attachment carrying the agent's conversation context for a
//                               replacement agent (Paseo: client.buildAgentForkContext), or null when unavailable.
//   sessionModeId?(target, mode) -> optional: the backend's mode id for an APM permission mode on a provider target
//                               (compared with an agent's modeId), or null when the provider has none.
//   setMode?(handle, modeId) -> optional: switches a live agent's permission mode (Paseo: set_agent_mode) and returns
//                               its view, or null when it cannot. The engine switches a bound implementer whose role
//                               policy changed, instead of replacing it; never into a bypass mode.
//   dispose?()               -> optional: unsubscribes every live timeline subscription and clears the backend's
//                               in-memory caches. Idempotent; callers run it before closing the backend connection.
//
// The engine always collects the report itself (lastTurn); no backend relies on a worker posting its own report.
// Hook events (agent.turn.after, agent.close.after) are hints only; they are lost while the plugin reloads.
// The engine reconciles by listing agents by label on every tick, so a missed event costs one tick, not a run.
export const BACKEND_METHODS = ["create", "list", "status", "lastTurn", "send", "respondToPermission", "archive"];

export function assertBackend(b) {
  const missing = BACKEND_METHODS.filter((m) => typeof b?.[m] !== "function");
  if (!b?.kind) missing.unshift("kind");
  if (missing.length) throw new Error(`backend ${b?.kind ?? "(unnamed)"} lacks ${missing.join(", ")}`);
  return b;
}

// The labels every run's agent carries, so the engine finds it again by listing (and the board draws it).
export function runLabels(run) {
  const l = { "apm.repo": run.repo || "", "apm.role": run.role, "apm.run": run.run };
  if (run.ref?.issue) l["apm.issue"] = String(run.ref.issue);
  if (run.ref?.pr) l["apm.pr"] = String(run.ref.pr);
  return l;
}

// An agent's name in Paseo: `#<issue>/<role> <issue title>` (`PR #<pr>/<role> <title>` for a PR without an issue; the
// role key alone for a run with neither), so the flat agents list shows the issue, the role and the task. A reviewer
// adds its slot (`#88/reviewer 2 <title>`); a revise or a retry adds ` · revise` and ` · attempt N` after the title.
// The machine-readable facts are the apm.* labels, never the name.
export const RUN_TITLE_MAX = 80;
export function runTitle(run, title = "") {
  const role = run.role === "reviewer" && run.review ? `reviewer ${run.review.slot + 1}` : run.role;
  const prefix = run.ref?.issue ? `#${run.ref.issue}/${role}` : run.ref?.pr ? `PR #${run.ref.pr}/${role}` : role;
  let task = !run.ref?.issue && !run.ref?.pr ? "" : String(title ?? "").replace(/\s+/g, " ").trim();
  if (task.length > RUN_TITLE_MAX) task = `${task.slice(0, RUN_TITLE_MAX - 1).trimEnd()}…`;
  const parts = [task ? `${prefix} ${task}` : prefix];
  if (run.role === "implementer" && run.phase === "revise") parts.push("revise");
  if ((run.attempt ?? 1) > 1) parts.push(`attempt ${run.attempt}`);
  return parts.join(" · ");
}

// The workspace's name: one workspace per issue, `#183 <issue title>`; a PR without an issue `PR #198 <title>`; the rest
// (a run for neither) an empty name. The supervisor has its own workspace, `APM/Supervisor`. A title that changed
// upstream is set again on the next run.
export const SUPERVISOR_KEY = "supervisor";
export const SUPERVISOR_WORKSPACE_TITLE = "APM/Supervisor";
export function workspaceTitle({ issue = null, pr = null, title = "" } = {}) {
  if (issue) return `#${issue}${title ? ` ${title}` : ""}`;
  if (pr) return `PR #${pr}${title ? ` ${title}` : ""}`;
  return "";
}

// The run state an agent's status implies for a run that is starting, running or waiting; null: no change.
export function stateFromAgent(agent) {
  if (!agent) return "lost";
  if (agent.status === "error") return "ended";
  if (agent.pendingPermissions > 0) return "waiting";
  if (agent.activeTurn || agent.status === "running" || agent.status === "initializing") return "running";
  if (agent.status === "idle" || agent.status === "closed" || agent.archived) return "ended";
  return null;
}

// Whether the agent reports a failure of a turn newer than the run's previous one (a failure the previous turn already
// reported does not count).
export function freshFailure(agent, delivery) {
  const stale = agent?.lastFailure?.turnId && delivery?.previousTurn && agent.lastFailure.turnId === delivery.previousTurn;
  return !stale && (agent?.status === "error" || Boolean(agent?.lastFailure));
}
