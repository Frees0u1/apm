// For you › Recently merged as the client shows it (docs/design.md 2.3). The model carries the 2 newest merges. Older
// pages come from GitHub (`apm.merged.page`) only when the user presses Older. These helpers join the two sources.
import { LEADING_AGENT_PREFIX } from "../shared/intake.mjs";
import { MERGED_PAGE, type MergedRow } from "../shared/panel.ts";
import type { Translator } from "./i18n";

// Split only the visible title. Both links and the Follow-up form still use the original row.
export function compactTitle(row: MergedRow) {
  const title = row.title?.trim() || `#${row.pr}`;
  const prefix = title.match(LEADING_AGENT_PREFIX)?.[0];
  return prefix && prefix.length < title.length
    ? { title: title.slice(prefix.length), prefix: prefix.trimEnd() }
    : { title, prefix: "" };
}

// The diff facts of a row, or null when the row has none (a record of an older engine). A count the record lacks reads as 0.
type MergedDiff = { commits: number; additions: number; deletions: number };
export function mergedDiff(row: MergedRow): MergedDiff | null {
  if (row.commits == null && row.additions == null && row.deletions == null) return null;
  return { commits: row.commits ?? 0, additions: row.additions ?? 0, deletions: row.deletions ?? 0 };
}

// The tags of a row, in order: the priority, `Epic`, and the rework count when the PR had 1 or more rework rounds. A tag
// shows only when its fact exists.
export type MergedTag = { kind: "priority"; text: string } | { kind: "epic" } | { kind: "rework"; count: number };
export function mergedTags(row: MergedRow): MergedTag[] {
  const out: MergedTag[] = [];
  if (row.priority) out.push({ kind: "priority", text: row.priority });
  if (row.epic) out.push({ kind: "epic" });
  if (row.rework != null && row.rework >= 1) out.push({ kind: "rework", count: row.rework });
  return out;
}

function tagLabel(x: MergedTag, t: Translator): string {
  if (x.kind === "priority") return t("merged.row.priority", { text: x.text });
  if (x.kind === "epic") return t("merged.row.epic");
  return t("merged.row.rework", { n: x.count });
}

// The accessible label of a row: the PR and its age, then the facts in place of the merge SHA (commits, additions,
// deletions, priority, epic, rework), each only when it exists.
export function mergedLabel(row: MergedRow, age: string, t: Translator): string {
  const diff = mergedDiff(row);
  const facts = [
    ...(diff ? [t("merged.row.commits", { n: diff.commits }), t("merged.row.additions", { n: diff.additions }), t("merged.row.deletions", { n: diff.deletions })] : []),
    ...mergedTags(row).map((x) => tagLabel(x, t)),
  ];
  return [t("merged.row.label", { pr: row.pr, title: row.title ? ` ${row.title}` : "", age }), ...facts].join(", ");
}

// The state of one repository's section: the pages loaded from GitHub (flattened), whether GitHub has more, and the page shown.
export type MergedState = { loaded: MergedRow[]; more: boolean; page: number };
export const NO_MERGED: MergedState = { loaded: [], more: true, page: 0 };

// The model's rows and the loaded rows as one list: no PR twice (the model wins), newest first.
export function mergedRows(model: readonly MergedRow[], loaded: readonly MergedRow[]): MergedRow[] {
  const seen = new Set<number>();
  const out: MergedRow[] = [];
  for (const r of [...model, ...loaded]) {
    if (seen.has(r.pr)) continue;
    seen.add(r.pr);
    out.push(r);
  }
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

// The rows of one page (0 is the newest).
export const pageOf = (rows: readonly MergedRow[], page: number): MergedRow[] => rows.slice(page * MERGED_PAGE, (page + 1) * MERGED_PAGE);

// Older is enabled while a later page holds rows, or GitHub may hold more.
export const hasOlder = (rows: readonly MergedRow[], s: MergedState): boolean => (s.page + 1) * MERGED_PAGE < rows.length || s.more;
export const hasNewer = (s: MergedState): boolean => s.page > 0;

// The time of the oldest known row: the `before` of the next GitHub read. Null without rows.
export const oldestAt = (rows: readonly MergedRow[]): string | null => rows.length ? rows[rows.length - 1].at : null;

// The state after a GitHub page arrived. `loaded` keeps every row known now, the model's rows too, so a row that later
// leaves the model stays in the list. The view moves to the page of the first new row. A page with no new row ends the list.
export function withPage(s: MergedState, model: readonly MergedRow[], rows: readonly MergedRow[], more: boolean): MergedState {
  const before = mergedRows(model, s.loaded);
  const loaded = [...before, ...rows];
  const seen = new Set(before.map((r) => r.pr));
  const first = mergedRows(model, loaded).findIndex((r) => !seen.has(r.pr));
  if (first < 0) return { loaded, more: false, page: s.page };
  return { loaded, more, page: Math.floor(first / MERGED_PAGE) };
}
