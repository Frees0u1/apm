// One older page of Recently merged (`apm.merged.page`): the pure part. `list` is one `gh pr list --state merged` batch.
// The rows are the merges before `t` that the client does not show, newest first, cut to `size`. GitHub gives the diff
// facts. The priority, Epic and rework facts come from `localOf`, the engine's own `merged` events of the days of the
// rows (the event is written a little after GitHub's merge, so the next day too). A merge from before the engine wrote
// them has none. A failed local read leaves the page with the GitHub facts only.
import { ignore } from "../shared/ignore.mjs";
import { utcDay } from "../shared/helpers.mjs";
import { mergedPageSchema, type MergedPage } from "../shared/panel.ts";

export type MergedPr = { number: number; title: string | null; mergeCommit: { oid: string } | null; mergedAt: string | null; commits?: unknown[]; additions?: number; deletions?: number };
type MergedLocalFact = { pr: number; priority?: string; epic?: boolean; rework?: number };
const DAY_MS = 86_400_000;

export function mergedPageOf(list: readonly MergedPr[], { t, skip, size, batch, localOf }: { t: number; skip: ReadonlySet<number>; size: number; batch: number; localOf?: (days: string[]) => MergedLocalFact[] }): MergedPage {
  const older = list.filter((p) => p.mergedAt && Date.parse(p.mergedAt) < t && !skip.has(p.number));
  const rows = older
    .map((p) => ({
      pr: p.number, title: p.title ?? null, sha: p.mergeCommit?.oid ?? null, at: p.mergedAt as string,
      ...(Array.isArray(p.commits) ? { commits: p.commits.length } : {}),
      ...(Number.isInteger(p.additions) ? { additions: p.additions } : {}),
      ...(Number.isInteger(p.deletions) ? { deletions: p.deletions } : {}),
    }))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, size);
  const local = new Map<number, MergedLocalFact>();
  try {
    for (const e of localOf?.(rows.flatMap((r) => [utcDay(Date.parse(r.at)), utcDay(Date.parse(r.at) + DAY_MS)])) ?? []) local.set(e.pr, e);
  } catch (e) {
    ignore("the page shows with the GitHub facts only when the local events cannot be read", e);
  }
  const full = rows.map((r) => {
    const l = local.get(r.pr);
    return { ...r, ...(l?.priority ? { priority: l.priority } : {}), ...(l?.epic ? { epic: true } : {}), ...(l?.rework != null ? { rework: l.rework } : {}) };
  });
  return mergedPageSchema.parse({ rows: full, more: older.length > size || list.length >= batch });
}
