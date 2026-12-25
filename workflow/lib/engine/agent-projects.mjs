// The Paseo project the engine's own workspaces live in. A planner, reviewer or verifier reads in a detached checkout
// of its own (checkouts.mjs); started on that bare directory, Paseo would register every one as a project named after
// the directory. Instead each repository has one project for all of them, `<repo>/agents`, made by `apm-flow setup`
// (or by the first run that needs it), and every checkout is attached to it as a workspace that is archived with its run.
// The implementer's issue worktree workspace lives in it too.
import { agentProjectName, DRAFT_REQUEST_TITLE } from "../../../server/paseo-workspace.mjs";
import { stateOf } from "./state/index.mjs";

// { name, root } of the repository's agents project (`repo` is owner/name or a bare name): the name Paseo shows, and the
// empty directory that backs it, a place of the engine state (`dir`: the state directory or a state).
export const agentProject = (dir, repo) => ({ name: agentProjectName(repo), root: stateOf(dir).place("projects/agents") });

// { project, path, title } of the repository's shared New request workspace: the agents project, the empty
// `<state>/requests` place (no git checkout), and the workspace title `APM/draft-request`.
export const draftRequestWorkspace = (dir, repo) => ({
  project: agentProject(dir, repo),
  path: stateOf(dir).place("requests"),
  title: DRAFT_REQUEST_TITLE,
});

