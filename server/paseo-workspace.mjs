// Shared Paseo project and workspace helpers for the engine backend (workflow/lib/engine/backends/paseo.mjs) and the
// board's server (index.server.ts). Lives in server/ so the Paseo plugin bundle stays within client/, server/ and shared/.
import { createHash, randomUUID } from "node:crypto";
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

const isArchivedWorkspace = (w) => Boolean(w?.archivedAt || w?.archivingAt || w?.archived);

async function listWorkspaceEntries(api, { includeArchived = false } = {}) {
  const out = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await api.workspaces.list({
      filter: { includeBackground: true, includeInternal: true, ...(includeArchived ? { includeArchived: true } : {}) },
      page: { limit: PAGE, ...(cursor ? { cursor } : {}) },
    });
    out.push(...res.entries);
    if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) return out;
    cursor = res.pageInfo.nextCursor;
  }
  throw new Error(`Paseo lists more than ${MAX_PAGES * PAGE} workspaces`);
}

// Every live (unarchived) Paseo workspace as { id, directory, projectId }. Fails rather than return a cut-off list.
export async function listAllWorkspaces(api) {
  const entries = await listWorkspaceEntries(api);
  return entries
    .filter((w) => !isArchivedWorkspace(w))
    .map((w) => ({ id: w.id, directory: w.workspaceDirectory ?? null, projectId: w.projectId ?? null }));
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

async function setWorkspaceTitle(api, id, title, log) {
  if (!title || typeof api.workspaces.ref !== "function") return;
  await api.workspaces.ref(id).setTitle(title).catch((e) => log?.(`workspace ${id}: could not set its title: ${e.message}`));
}

// Deterministic per-repository create key that advances whenever another workspace over the folder has been archived,
// so concurrent creates still deduplicate while an archived workspace is never replayed by Paseo's idempotency cache.
function draftWorkspaceKey(repo, projectName, archivedIds) {
  const base = `apm:draft-request:${String(repo || projectName).toLowerCase()}`;
  if (!archivedIds.length) return base;
  const sig = createHash("sha256").update([...archivedIds].sort().join(",")).digest("hex").slice(0, 12);
  return `${base}:v${archivedIds.length}:${sig}`;
}

async function createLiveDraftWorkspace(api, { dir, projectId, key, archivedSet }) {
  const source = { kind: "directory", path: dir, projectId };
  let ws = await api.workspaces.create({ source, idempotencyKey: key });
  let id = ws?.id ?? ws?.workspaceId ?? null;
  // Belt-and-suspenders: if Paseo's idempotency cache still replayed an archived workspace (e.g. omitted from list), retry once with a fresh key.
  if (id && (isArchivedWorkspace(ws) || archivedSet.has(id))) {
    ws = await api.workspaces.create({ source, idempotencyKey: `${key}:${randomUUID()}` });
    id = ws?.id ?? ws?.workspaceId ?? null;
  }
  return id && !isArchivedWorkspace(ws) && !archivedSet.has(id) ? id : null;
}

// Gets the repository's shared New request workspace (`APM/draft-request` in `<repo>/agents`), making it when missing.
// Reuses an existing live (not archived) workspace over `path` (repairing its title if needed); refuses without a daemon
// client so no stray project is made.
export async function ensureDraftWorkspace({ api, client, log }, { project, path: dir, title }, repo) {
  if (!client || typeof client.addProject !== "function") {
    throw new Error(`cannot open ${title} in ${project.name}: the board has no Paseo daemon client`);
  }
  if (typeof api?.workspaces?.create !== "function") {
    throw new Error(`cannot open ${title} in ${project.name}: Paseo cannot create a workspace`);
  }
  const projectId = await ensureAgentProject({ api, client }, project);
  fs.mkdirSync(dir, { recursive: true });
  const entries = await listWorkspaceEntries(api, { includeArchived: true });
  const matching = entries.filter((w) => w.workspaceDirectory && sameFolder(w.workspaceDirectory, dir) && (!w.projectId || w.projectId === projectId));
  const existing = matching.find((w) => !isArchivedWorkspace(w));
  if (existing) {
    const currentTitle = existing.name ?? existing.title ?? null;
    if (title && currentTitle !== title) await setWorkspaceTitle(api, existing.id, title, log);
    return { workspaceId: existing.id, cwd: dir };
  }
  const archivedIds = matching.filter(isArchivedWorkspace).map((w) => w.id).filter(Boolean);
  const key = draftWorkspaceKey(repo, project.name, archivedIds);
  const id = await createLiveDraftWorkspace(api, { dir, projectId, key, archivedSet: new Set(archivedIds) });
  if (!id) throw new Error(`Paseo made no live workspace for ${title} in ${project.name}`);
  await setWorkspaceTitle(api, id, title, log);
  return { workspaceId: id, cwd: dir };
}
