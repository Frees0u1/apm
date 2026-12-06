// The launcher backend interface (03 sections 3.1 and 3.3). The engine core never imports Paseo: a backend is an
// object with these methods, so the Paseo backend (W2), the process backend and the in-memory fake used by tests are
// interchangeable.
//
//   kind                     "paseo" | "process" | "host" | "memory"
//   delivery                 "last-turn": the engine reads the report from lastTurn() and decides no_report itself;
//                            "legacy": the worker posts its own report (report parse --record moves the run on)
//   create(spec)             -> { kind, agentId?, workspaceId?, pid?, logFile? } the handle. spec: { run, title, cwd,
//                               worktree?, provider, model, thinking, mode, prompt, labels, metadata,
//                               idempotencyKey } (idempotencyKey = run id: a retried create returns the same agent)
//   list({ labels, runs })   -> [{ handle, labels, status, pendingPermissions, archived }], every agent carrying the
//                               labels (Paseo: agents.list by label over the engine's own daemon connection).
//                               status: "initializing" | "running" | "idle" | "error" | "closed"
//   lastTurn(handle)         -> { text, at } | null, the final assistant turn (the report source)
//   send(handle, text)       -> continues the agent with a message (re-ask for a report, overseer briefs)
//   archive(handle)          -> archives the agent (after published; never autoArchive, spike S5)
//
// Spike S1: hook events (agent.turn.after, agent.close.after) are hints only; they are lost while the plugin reloads.
// The engine reconciles by listing agents by label on every tick, so a missed event costs one tick, not a run.
export const BACKEND_METHODS = ["create", "list", "lastTurn", "send", "archive"];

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

// The fixed title format: `[apm:verifier PR #144] <title>`.
export const runTitle = (run, title = "") => `[apm:${run.role} ${run.ref?.pr && run.role !== "implementer" ? `PR #${run.ref.pr}` : run.ref?.issue ? `#${run.ref.issue}` : run.role}]${title ? ` ${title}` : ""}`;

// The run state an agent's status implies for a run that is starting, running or waiting; null: no change.
export function stateFromAgent(agent) {
  if (!agent) return "lost";
  if (agent.status === "error") return "ended";
  if (agent.pendingPermissions > 0) return "waiting";
  if (agent.status === "running" || agent.status === "initializing") return "running";
  if (agent.status === "idle" || agent.status === "closed" || agent.archived) return "ended";
  return null;
}
