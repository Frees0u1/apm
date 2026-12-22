// The Docs view lists files by folder (docs/design.md 11): the repository root first, then docs/, then workflow/spec/,
// then every other folder in name order. Files keep their name order inside a folder.
export type DocsGroup = { dir: string; title: string; files: { path: string; name: string }[] };

const FIRST = ["", "docs", "workflow/spec"];

// The banner for a failed read. The path shows on the line above it, and the server refusal starts with "Can't read <path>: ",
// so that lead-in is cut and the banner gives the reason only.
export function readErrorText(path: string, error: string): string {
  const lead = `Can't read ${path}: `;
  return `Couldn't read this file: ${error.startsWith(lead) ? error.slice(lead.length) : error}`;
}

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
