// One older page of Recently merged (`apm.merged.page`). `list` is one `gh pr list --state merged` batch. The rows are the
// merges before `t` that the client does not show, newest first, cut to `size`. GitHub gives the diff facts. The
// priority, Epic and rework facts come from `localOf`, the engine's own `merged` events of the days of the rows (the event
// is written a little after GitHub's merge, so the next day too). For a row with no local priority or Epic, `github`
// reads them from the closing issue. A merge from before the engine wrote them has no rework count. A failed read leaves
// the page with the facts it has: the page never fails for a fact.
import { ignore } from "../shared/ignore.mjs";
import { utcDay } from "../shared/helpers.mjs";
import { labelNames } from "../shared/queue-order.mjs";
import { EPIC_LABEL } from "../shared/contracts.ts";
import { mergedPageSchema, type MergedPage } from "../shared/panel.ts";

export type MergedPr = { number: number; title: string | null; mergeCommit: { oid: string } | null; mergedAt: string | null; commits?: unknown[]; additions?: number; deletions?: number; closingIssuesReferences?: { number: number }[] };
type MergedLocalFact = { pr: number; priority?: string; epic?: boolean; rework?: number };
// What a row can still get from GitHub: the true commit count (the list gives at most 100) and the tags of the closing issue.
export type MergedGithub = { commits(pr: number): Promise<number | null>; tags(issue: number): Promise<{ priority?: string; epic?: boolean }> };
const DAY_MS = 86_400_000;
const LIST_COMMITS_MAX = 100;
const PARENT_DEPTH = 2;

type IssueRead = { body?: string | null; labels?: { name: string }[] };

// The GitHub reads of one repository. `priorities` are its priority labels, highest first. Each read throws on failure.
export function githubReader(gh: (args: string[]) => Promise<string>, repo: string, priorities: readonly string[]): MergedGithub {
  const issue = async (n: number) => JSON.parse(await gh(["api", `repos/${repo}/issues/${n}`])) as IssueRead;
  const names = (i: IssueRead) => labelNames(i);
  return {
    commits: async (pr) => {
      const n = Number(await gh(["api", `repos/${repo}/pulls/${pr}`, "--jq", ".commits"]));
      return Number.isInteger(n) && n >= 0 ? n : null;
    },
    tags: async (n) => {
      const first = await issue(n);
      const has = new Set(names(first));
      const hit = priorities.find((p) => has.has(p));
      let epic = has.has(EPIC_LABEL);
      // An item of an epic: one of its `Part of #<parent>` trackers, within two levels, has the Epic label.
      let body = first.body;
      const seen = new Set([n]);
      for (let d = 0; !epic && d < PARENT_DEPTH; d++) {
        const parent = Number(/^Part of #(\d+)\.?\s*$/m.exec(body ?? "")?.[1]) || 0;
        if (!parent || seen.has(parent)) break;
        seen.add(parent);
        const p = await issue(parent);
        epic = names(p).includes(EPIC_LABEL);
        body = p.body;
      }
      return { ...(hit ? { priority: hit.split(":").pop() as string } : {}), ...(epic ? { epic: true } : {}) };
    },
  };
}

export async function mergedPageOf(list: readonly MergedPr[], { t, skip, size, batch, localOf, github }: { t: number; skip: ReadonlySet<number>; size: number; batch: number; localOf?: (days: string[]) => MergedLocalFact[]; github?: MergedGithub }): Promise<MergedPage> {
  const older = list.filter((p) => p.mergedAt && Date.parse(p.mergedAt) < t && !skip.has(p.number));
  const picked = older.sort((a, b) => Date.parse(b.mergedAt as string) - Date.parse(a.mergedAt as string)).slice(0, size);
  const local = new Map<number, MergedLocalFact>();
  try {
    for (const e of localOf?.(picked.flatMap((p) => [utcDay(Date.parse(p.mergedAt as string)), utcDay(Date.parse(p.mergedAt as string) + DAY_MS)])) ?? []) local.set(e.pr, e);
  } catch (e) {
    ignore("the page shows with the GitHub facts only when the local events cannot be read", e);
  }
  const rows = await Promise.all(picked.map((p) => rowOf(p, local.get(p.number), github)));
  return mergedPageSchema.parse({ rows, more: older.length > size || list.length >= batch });
}

// `gh pr list` gives at most 100 commits, so a list of 100 may be longer: GitHub's own count is the fact.
async function commitsOf(p: MergedPr, github?: MergedGithub): Promise<number | undefined> {
  const listed = Array.isArray(p.commits) ? p.commits.length : undefined;
  if (!github || listed !== LIST_COMMITS_MAX) return listed;
  return github.commits(p.number).then((n) => n ?? listed, (e) => { ignore("the list count of the commits stays", e); return listed; });
}

// The tags the local event lacks, from the closing issue.
async function tagsOf(p: MergedPr, l: MergedLocalFact | undefined, github?: MergedGithub): Promise<{ priority?: string; epic?: boolean }> {
  const have = { priority: l?.priority, epic: l?.epic };
  const issue = p.closingIssuesReferences?.[0]?.number;
  if (!github || !issue || (have.priority && have.epic)) return have;
  const g = await github.tags(issue).catch((e) => { ignore("the row shows with the tags it has", e); return undefined; });
  return { priority: have.priority ?? g?.priority, epic: have.epic || g?.epic };
}

async function rowOf(p: MergedPr, l: MergedLocalFact | undefined, github?: MergedGithub) {
  const [commits, { priority, epic }] = await Promise.all([commitsOf(p, github), tagsOf(p, l, github)]);
  return {
    pr: p.number, title: p.title ?? null, sha: p.mergeCommit?.oid ?? null, at: p.mergedAt as string,
    ...(commits !== undefined ? { commits } : {}),
    ...(Number.isInteger(p.additions) ? { additions: p.additions } : {}),
    ...(Number.isInteger(p.deletions) ? { deletions: p.deletions } : {}),
    ...(priority ? { priority } : {}), ...(epic ? { epic: true } : {}), ...(l?.rework != null ? { rework: l.rework } : {}),
  };
}
