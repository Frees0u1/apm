// New request cleanup (docs/design.md section 6): when a request's session ends, its Paseo workspaces are archived,
// its Paseo projects deleted and its scratch folder and images removed. Every path is checked to lie strictly inside
// <cache>/requests/<id>, by real path, before anything is touched. Nothing here throws: a step that fails is returned
// in `left`, so the board can show what remains and why.
import { readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";

// What a request id looks like (a UUID-like token); anything else under the requests folder is not ours to remove.
export const ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

type Workspace = { id: string; workspaceDirectory?: string | null; projectRootPath?: string | null; archivedAt?: string | null };
type Page = { hasMore?: boolean; nextCursor?: string | null };
export type CleanupApi = {
  workspaces: {
    list(options?: { page?: { limit: number; cursor?: string } }): Promise<{ entries: Workspace[]; pageInfo?: Page }>;
    archive(id: string): Promise<unknown>;
  };
};
// The low-level daemon client's project calls (the high-level PaseoApi has none).
export type CleanupClient = {
  listProjects(): Promise<{ projects: { projectId: string; projectRootPath: string }[] }>;
  removeProject(id: string): Promise<unknown>;
};
export type CleanupDeps = { cache: string; api: CleanupApi; client: CleanupClient; remove?: (p: string) => Promise<void> };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0];

// The real path of p; a path that does not exist yet resolves through its nearest existing parent.
async function real(p: string): Promise<string> {
  let cur = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(await realpath(cur), ...tail.reverse());
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return path.resolve(p);
      tail.push(path.basename(cur));
      cur = up;
    }
  }
}

// The request id whose folder contains p (p may be the folder itself); null for the root, anything outside it or
// anything not shaped like a request id.
export async function requestIdOf(root: string, p: string): Promise<string | null> {
  const rel = path.relative(await real(root), await real(p));
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  const first = rel.split(path.sep)[0];
  return ID_SHAPE.test(first) ? first : null;
}

type Survey = { workspaces: Map<string, { id: string; dir: string }[]>; projects: Map<string, { id: string; dir: string }[]> };

async function survey(d: CleanupDeps, root: string): Promise<Survey> {
  const out: Survey = { workspaces: new Map(), projects: new Map() };
  const add = async (into: Survey["workspaces"], id: string, dir: string) => {
    const req = await requestIdOf(root, dir);
    if (req) into.set(req, [...(into.get(req) ?? []), { id, dir }]);
  };
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const res = await d.api.workspaces.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    for (const w of res.entries) if (!w.archivedAt) await add(out.workspaces, w.id, w.workspaceDirectory || w.projectRootPath || "");
    if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
    cursor = res.pageInfo.nextCursor;
  }
  for (const p of (await d.client.listProjects()).projects) await add(out.projects, p.projectId, p.projectRootPath);
  return out;
}

// Releases one request; `s` is a survey already taken (the sweep takes one for all), or null when Paseo could not be read.
async function releaseWith(d: CleanupDeps, root: string, id: string, s: Survey | null, surveyError: string | null): Promise<string[]> {
  const left: string[] = [];
  if (!s) left.push(`Paseo not read: ${surveyError}`);
  for (const w of s?.workspaces.get(id) ?? []) {
    try { await d.api.workspaces.archive(w.id); } catch (e) { left.push(`Paseo workspace ${w.dir} not archived: ${message(e)}`); }
  }
  for (const p of s?.projects.get(id) ?? []) {
    try { await d.client.removeProject(p.id); } catch (e) { left.push(`Paseo project ${p.dir} not deleted: ${message(e)}`); }
  }
  const remove = d.remove ?? ((p: string) => rm(p, { recursive: true, force: true }));
  for (const dir of [path.join(root, id), path.join(d.cache, "request-images", id)]) {
    try { await remove(dir); } catch (e) { left.push(`${dir} not removed: ${message(e)}`); }
  }
  return left;
}

// What is left of the request after the release; [] when nothing is.
export async function releaseRequest(d: CleanupDeps, id: string): Promise<string[]> {
  if (!ID_SHAPE.test(id)) return [`not a request id: ${id}`];
  const root = path.join(d.cache, "requests");
  let s: Survey | null = null;
  let err: string | null = null;
  try { s = await survey(d, root); } catch (e) { err = message(e); }
  return releaseWith(d, root, id, s, err);
}

// Releases every request under the requests folder (folders, workspaces, projects) and every image folder that no live
// request claims. `live`: ids kept; `busy`: directories of agents still running, which also keep their request.
// Returns what is left per id; a request with nothing left is absent. Throws when Paseo cannot be read.
// `live` is asked again just before each release, so a request submitted while the sweep runs is not taken.
export async function sweepRequests(d: CleanupDeps, live: (id: string) => boolean, busy: readonly string[] = []): Promise<Map<string, string[]>> {
  const root = path.join(d.cache, "requests");
  const kept = new Set<string>();
  for (const dir of busy) {
    const id = await requestIdOf(root, dir);
    if (id) kept.add(id);
  }
  // Without Paseo's view nothing is known to be orphaned: the error goes to the caller, which logs it.
  const s = await survey(d, root);
  const ids = new Set<string>([...s.workspaces.keys(), ...s.projects.keys()]);
  for (const dir of [root, path.join(d.cache, "request-images")]) {
    for (const name of await readdir(dir).catch(() => [] as string[])) if (ID_SHAPE.test(name)) ids.add(name);
  }
  const out = new Map<string, string[]>();
  for (const id of ids) {
    if (kept.has(id) || live(id)) continue;
    const left = await releaseWith(d, root, id, s, null);
    if (left.length) out.set(id, left);
  }
  return out;
}
