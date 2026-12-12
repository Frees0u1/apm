// The Paseo projects the engine's own checkouts live in. A planner, reviewer or verifier reads in a detached checkout
// of its own (checkouts.mjs); started on that bare directory, Paseo would register every one as a project named after
// the directory. Instead each role has one project per repository, `<repo> · <role>`, made by `apm-flow setup` (or by
// the first run that needs it), and the checkout is attached to it as a workspace that is archived with the run.
import path from "node:path";

export const AGENT_PROJECT_ROLES = ["planner", "reviewer", "verifier"];

// { name, root } of the project for `role` in `repo` (owner/name or a bare name): the name Paseo shows, and the empty
// directory that backs it, inside the engine's state directory `dir`.
export const agentProject = (dir, repo, role) => ({ name: `${String(repo || "repo").split("/").at(-1)} · ${role}`, root: path.join(dir, "projects", role) });

// Makes sure every role's project exists (the backend's ensureProject is idempotent); returns their names.
export async function ensureAgentProjects(backend, dir, repo) {
  if (typeof backend?.ensureProject !== "function") throw new Error("this backend cannot make projects");
  const names = [];
  for (const role of AGENT_PROJECT_ROLES) {
    const p = agentProject(dir, repo, role);
    await backend.ensureProject(p);
    names.push(p.name);
  }
  return names;
}
