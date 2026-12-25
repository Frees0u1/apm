// Shared Paseo project and workspace helpers for the engine backend (workflow/lib/engine/backends/paseo.mjs) and the
// board's server (index.server.ts). Lives in server/ so the Paseo plugin bundle stays within client/, server/ and shared/.
import fs from "node:fs";
import path from "node:path";

const PAGE = 100;
const MAX_PAGES = 50;

export const DRAFT_REQUEST_TITLE = "APM/draft-request";
export const agentProjectName = (repo) => `${String(repo || "repo").split("/").at(-1)}/agents`;

// Real path through symlinks, resolving a missing leaf through its nearest existing parent (macOS /var -> /private/var).
function realPath(p) {
  const abs = path.resolve(p);
  const rest = [];
  for (let cur = abs; ; cur = path.dirname(cur)) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest);
    } catch {
      if (path.dirname(cur) === cur) return abs;
      rest.unshift(path.basename(cur));
    }
  }
}

const sameFolder = (a, b) => realPath(a) === realPath(b);

// { project, path, title } for a repository's shared New request workspace (`APM/draft-request` in `<repo>/agents`
// over `<state>/requests`). Mirrors `draftRequestWorkspace` in workflow/lib/engine/agent-projects.mjs.
export const draftRequestSpec = (baseDir, repo) => ({
  project: { name: agentProjectName(repo), root: path.join(baseDir, "projects", "agents") },
  path: path.join(baseDir, "requests"),
  title: DRAFT_REQUEST_TITLE,
});

// Every live (unarchived) Paseo workspace as { id, directory, projectId }. Fails rather than return a cut-off list.
export async function listAllWorkspaces(api) {
  const out = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await api.workspaces.list({ filter: { includeBackground: true, includeInternal: true }, page: { limit: PAGE, ...(cursor ? { cursor } : {}) } });
    out.push(...res.entries
      .filter((w) => !w.archivedAt && !w.archivingAt && !w.archived)
      .map((w) => ({ id: w.id, directory: w.workspaceDirectory ?? null, projectId: w.projectId ?? null })));
    if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) return out;
    cursor = res.pageInfo.nextCursor;
  }
  throw new Error(`Paseo lists more than ${MAX_PAGES * PAGE} workspaces`);
}

// The id of the project whose root directory is `root` (the name is only a label, and the state directory already
// tells repositories apart), made on first use: an empty directory added as a project and renamed. Needs a daemon client.
export async function ensureAgentProject({ api, client }, { name, root }) {
  if (!client || typeof client.addProject !== "function") {
    throw new Error(`cannot open ${name}: the backend has no daemon client`);
  }
  const found = ((await api.projects.list()).projects ?? []).find((p) => p.projectRootPath && sameFolder(p.projectRootPath, root));
  if (found) return found.projectId;
  fs.mkdirSync(root, { recursive: true });
  const added = await client.addProject(root);
  const id = added?.project?.projectId;
  if (!id) throw new Error(`Paseo could not add the project ${name}: ${added?.error ?? "no project returned"}`);
  await client.renameProject(id, name);
  return id;
}

// Gets the repository's shared New request workspace (`APM/draft-request` in `<repo>/agents`), making it when missing.
// Reuses an existing live (not archived) workspace over `path`; refuses without a daemon client so no stray project is made.
export async function ensureDraftWorkspace({ api, client, log }, { project, path: dir, title }, repo) {
  if (!client || typeof client.addProject !== "function") {
    throw new Error(`cannot open ${title} in ${project.name}: the board has no Paseo daemon client`);
  }
  if (typeof api?.workspaces?.create !== "function") {
    throw new Error(`cannot open ${title} in ${project.name}: Paseo cannot create a workspace`);
  }
  const projectId = await ensureAgentProject({ api, client }, project);
  fs.mkdirSync(dir, { recursive: true });
  const listed = await listAllWorkspaces(api);
  const existing = listed.find((w) => w.directory && sameFolder(w.directory, dir) && (!w.projectId || w.projectId === projectId));
  if (existing) return { workspaceId: existing.id, cwd: dir };
  const key = `apm:draft-request:${String(repo || project.name).toLowerCase()}`;
  const ws = await api.workspaces.create({
    source: { kind: "directory", path: dir, projectId },
    idempotencyKey: key,
  });
  const id = ws?.id ?? ws?.workspaceId ?? null;
  if (!id) throw new Error(`Paseo made no workspace for ${title} in ${project.name}`);
  if (title && typeof api.workspaces.ref === "function") {
    await api.workspaces.ref(id).setTitle(title).catch((e) => log?.(`workspace ${id}: could not set its title: ${e.message}`));
  }
  return { workspaceId: id, cwd: dir };
}
