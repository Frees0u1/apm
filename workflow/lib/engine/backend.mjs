// The launcher backend interface. The contract is in backend.d.mts (the types, with each rule as JSDoc) and in
// test/backend-conformance.test.mjs (the rules that types cannot say, run against every backend). A new backend must pass
// the suite. The engine core never imports Paseo; the in-memory fake (backends/memory.mjs) stands in for it in tests.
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

// An agent's name in Paseo: `#<issue>/PR<pr>/<role> <task>`, so the flat agents list shows the issue, the PR, the role and
// the task in one form. The `PR<pr>` part shows only when the run has a PR. A PR without an issue gives `PR<pr>/<role>
// <task>`; a run with neither gives the role key alone. The role is a short key (ROLE_KEYS); a reviewer in slot 2 or
// later adds its number (`reviewer2`). The task is the title without its `[<agent>]` tag. A retry adds ` · attempt N`
// after the task. The machine-readable facts are the apm.* labels, never the name: no code reads a name.
export const RUN_TITLE_MAX = 80;
const ROLE_KEYS = { planner: "plan", implementer: "impl", verifier: "verify", reviewer: "reviewer", setup: "setup", "follow-up": "follow-up" };
const roleKey = (run) => {
  const key = ROLE_KEYS[run.role] ?? run.role;
  return run.role === "reviewer" && run.review?.slot > 0 ? `${key}${run.review.slot + 1}` : key;
};
// The task text of a name: the title without leading `[tag]` groups, on one line, cut at RUN_TITLE_MAX.
function taskText(title = "") {
  const task = String(title ?? "").replace(/\s+/g, " ").trim().replace(/^(\[[^\]\s]+\]\s*)+/, "");
  return task.length > RUN_TITLE_MAX ? `${task.slice(0, RUN_TITLE_MAX - 1).trimEnd()}…` : task;
}
export function runTitle(run, title = "") {
  const { issue = null, pr = null, followUp = null } = run.ref ?? {};
  const prefix = [issue ? `#${issue}` : null, pr ? `PR${pr}` : null, followUp, roleKey(run)].filter(Boolean).join("/");
  const task = !issue && !pr ? "" : taskText(title);
  const parts = [task ? `${prefix} ${task}` : prefix];
  if ((run.attempt ?? 1) > 1) parts.push(`attempt ${run.attempt}`);
  return parts.join(" · ");
}

// The run with the PR of its job in its ref: a continuation's record may not carry the PR yet.
export const withPr = (run, pr) => (pr && !run.ref?.pr ? { ...run, ref: { ...run.ref, pr } } : run);

// The workspace's name: the agent's name without its attempt suffix (`#183/PR190/impl <task>`). The supervisor has its own
// workspace, `APM/Supervisor`. A title that changed upstream is set again on the next run.
export const SUPERVISOR_KEY = "supervisor";
export const SUPERVISOR_WORKSPACE_TITLE = "APM/Supervisor";
export function workspaceTitle(run, title = "") {
  return runTitle({ ...run, attempt: 1 }, title);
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
