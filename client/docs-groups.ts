// The Docs view lists files by folder (docs/design.md 11): the repository root first, then docs/, then workflow/spec/,
// then every other folder in name order. Files keep their name order inside a folder.
export type DocsGroup = { dir: string; title: string; files: { path: string; name: string }[] };

const FIRST = ["", "docs", "workflow/spec"];

export function groupDocs(paths: readonly string[]): DocsGroup[] {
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
    .map((dir) => ({ dir, title: dir ? `${dir}/` : "Repository root", files: byDir.get(dir)! }));
}
