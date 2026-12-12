// The Paseo project the engine's own checkouts live in. A planner, reviewer or verifier reads in a detached checkout
// of its own (checkouts.mjs); started on that bare directory, Paseo would register every one as a project named after
// the directory. Instead each repository has one project for all of them, `<repo>/agents`, made by `apm-flow setup`
// (or by the first run that needs it), and every checkout is attached to it as a workspace that is archived with its run.
import path from "node:path";

// { name, root } of the repository's agents project (`repo` is owner/name or a bare name): the name Paseo shows, and the
// empty directory that backs it, inside the engine's state directory `dir`.
export const agentProject = (dir, repo) => ({ name: `${String(repo || "repo").split("/").at(-1)}/agents`, root: path.join(dir, "projects", "agents") });

// Makes sure the project exists (the backend's ensureProject is idempotent); returns its name.
export async function ensureAgentProject(backend, dir, repo) {
  if (typeof backend?.ensureProject !== "function") throw new Error("this backend cannot make projects");
  const project = agentProject(dir, repo);
  await backend.ensureProject(project);
  return project.name;
}
