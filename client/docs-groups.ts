// The Docs view lists files by folder (docs/design.md 11): the repository root first, then docs/, then workflow/spec/,
// then every other folder in name order. Files keep their name order inside a folder.
import type { Translate } from "./i18n/index.ts";

export type DocsGroup = { dir: string; title: string; files: { path: string; name: string }[] };

const FIRST = ["", "docs", "workflow/spec"];

// The open file: a path that is still tracked is kept. An untracked path gives none on a phone (it shows the list), and the first file on a wide screen.
export function docsCurrent(paths: readonly string[], open: string | null, compact: boolean): string | null {
  if (open !== null && paths.includes(open)) return open;
  return compact ? null : (groupPaths(paths)[0]?.files[0]?.path ?? null);
}

// The kept file is stale when the list is known (`ok`) and no longer tracks it: Screen then drops it from its slot.
export function docsStale(ok: boolean, paths: readonly string[], open: string | null): boolean {
  return ok && open !== null && !paths.includes(open);
}

// The banner for a failed read. The path shows on the line above it, and the server refusal starts with "Can't read <path>: ",
// so that lead-in is cut and the banner gives the reason only.
export function readErrorText(path: string, error: string, t: Translate): string {
  const lead = `Can't read ${path}: `;
  return t("docs.readError", { error: error.startsWith(lead) ? error.slice(lead.length) : error });
}

// The title of a group is the folder, and "" is the repository root: groupDocs gives it its name.
type PathGroup = Omit<DocsGroup, "title">;

export function groupDocs(paths: readonly string[], t: Translate): DocsGroup[] {
  return groupPaths(paths).map((g) => ({ ...g, title: g.dir ? `${g.dir}/` : t("docs.group.root") }));
}

function groupPaths(paths: readonly string[]): PathGroup[] {
  const byDir = new Map<string, DocsGroup["files"]>();
  for (const path of [...paths].sort()) {
    const slash = path.lastIndexOf("/");
    const dir = slash < 0 ? "" : path.slice(0, slash);
    const list = byDir.get(dir) ?? [];
    list.push({ path, name: slash < 0 ? path : path.slice(slash + 1) });
    byDir.set(dir, list);
  }
  const rank = (dir: string) => { const i = FIRST.indexOf(dir); return i < 0 ? FIRST.length : i; };
  return [...byDir.keys()]
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((dir) => ({ dir, files: byDir.get(dir)! }));
}
