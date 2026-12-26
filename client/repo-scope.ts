// The Board shows one repository at a time (docs/design.md section 7). These pure helpers pick it and cut the lists the
// server returns for every repository down to it. Node-importable (no react-native), so test/repo-scope.test.ts runs it.
import type { Issue, Pr } from "../shared/contracts.ts";

import { sameName } from "../shared/helpers.mjs";

// The repository to show: the saved choice when it is still in the list, else the first one ("" when there is none).
export function pickRepo(repos: readonly string[], saved: string | null | undefined): string {
  return repos.find((r) => !!saved && sameName(r, saved)) ?? repos[0] ?? "";
}

type IssueData = {
  issues: Issue[]; errors: { repo: string; message: string }[]; states: string[]; repoStates: Record<string, string[]>;
  blocked: string | null; blockedLabels: string[]; supervisors: { repo: string; agentId: string }[];
};
type PrData = { prs: Pr[]; errors: { repo: string; message: string }[]; supervisors: { repo: string; agentId: string }[] };

// A repository's blocked label is the one of the server's labels that is one of its own states.
const blockedOf = (d: Pick<IssueData, "blockedLabels">, own: readonly string[] | undefined) => d.blockedLabels.find((l) => own?.includes(l)) ?? null;

// The issue list of one repository: its issues, errors and supervisor, its own columns and its own blocked label.
// A repository whose workflow file could not be read has no states of its own: the union stands in, as it does for a card.
export function scopeIssues<T extends IssueData>(data: T, repo: string): T {
  const own = Object.entries(data.repoStates).find(([r]) => sameName(r, repo));
  return {
    ...data,
    issues: data.issues.filter((i) => sameName(i.repo, repo)),
    errors: data.errors.filter((e) => sameName(e.repo, repo)),
    supervisors: data.supervisors.filter((s) => sameName(s.repo, repo)),
    states: own ? own[1] : data.states,
    repoStates: own ? { [own[0]]: own[1] } : {},
    blocked: own ? blockedOf(data, own[1]) : data.blocked,
    blockedLabels: own ? data.blockedLabels.filter((l) => own[1].includes(l)) : data.blockedLabels,
  };
}

// The pull request list of one repository: its PRs, errors and supervisor.
export function scopePrs<T extends PrData>(data: T, repo: string): T {
  return {
    ...data,
    prs: data.prs.filter((p) => sameName(p.repo, repo)),
    errors: data.errors.filter((e) => sameName(e.repo, repo)),
    supervisors: data.supervisors.filter((s) => sameName(s.repo, repo)),
  };
}

export type PreviewRead = { repo: string; preview: { at: string; prs: { number: number; title: string; url: string }[] } | null };
export type PrsView<P> =
  | { kind: "full" }
  | { kind: "kept" }
  | { kind: "preview"; preview: P }
  | { kind: "loading" }
  | { kind: "none" };

// What For you draws for the selected repository. The full list (scoped to it) shows only while nothing failed: a read
// error, an error entry of this repository or a failed login puts the local preview in its place (the retained rows
// of an older read are not shown over a current error). A successful full read, an empty list included, replaces the
// preview. A preview read for another repository never shows.
// A full answer that does not name the selected repository (read before it was added) is no answer for it yet.
// A preview older than PREVIEW_MAX_AGE_MS (the server's snapshot limit) does not show.
// `kept`: the list is the last good answer of an earlier session (client/kept-read.ts). It shows at once and stays while a
// read fails, with no action, until a fresh answer replaces it.
export const PREVIEW_MAX_AGE_MS = 15 * 60_000;
export function prsView(a: { data: { errors: { message: string }[]; repos?: string[] } | undefined; failed: boolean; loading: boolean; repo: string; preview: PreviewRead | undefined; now?: number; kept?: boolean }): PrsView<NonNullable<PreviewRead["preview"]>> {
  const covered = !!a.data && (!a.data.repos || a.data.repos.some((r) => sameName(r, a.repo)));
  const failed = a.failed || !!a.data?.errors.length;
  if (covered && a.kept) return { kind: "kept" };
  if (covered && !failed) return { kind: "full" };
  const p = a.preview && sameName(a.preview.repo, a.repo) ? a.preview.preview : null;
  if (p && (a.now ?? Date.now()) - Date.parse(p.at) <= PREVIEW_MAX_AGE_MS) return { kind: "preview", preview: p };
  return (a.loading || (!!a.data && !covered)) && !failed ? { kind: "loading" } : { kind: "none" };
}

// The data Tasks draws for an issuesView kind. full: the list. preview: the snapshot cards with the list's error entries
// (so the banners show over them). loading: nothing. none (a failed read, no usable preview): the rows retained from an
// older read do not stand in for the failed one, only the error entries stay, or nothing without any.
export function issuesShown<P extends object, L extends { errors: { repo: string; message: string }[]; issues: unknown[]; repos?: string[] }, S>(
  kind: "full" | "kept" | "preview" | "loading" | "none", preview: P | null, list: L | undefined, supervisors: S,
) {
  if (kind === "preview" && preview) return { ...preview, errors: list?.errors ?? [], supervisors, repos: list?.repos };
  if (kind === "none") return list?.errors.length ? { ...list, issues: [] } : undefined;
  return kind === "loading" ? undefined : list;
}

type IssuePreviewRead = { repo: string; preview: (Pick<IssueData, "issues" | "states" | "repoStates" | "blocked" | "blockedLabels"> & { at: string }) | null };
type IssuesView<P> =
  | { kind: "full" }
  | { kind: "kept" }
  | { kind: "preview"; preview: P }
  | { kind: "loading" }
  | { kind: "none" };

// What Tasks draws for the selected repository, by the same rules as prsView: the full list shows only while nothing
// failed; a read error or an error entry puts the local preview (without actions) in its place; a successful full read
// replaces it; a preview of another repository or older than PREVIEW_MAX_AGE_MS never shows.
export function issuesView(a: { data: { errors: { message: string }[]; repos?: string[] } | undefined; failed: boolean; loading: boolean; repo: string; preview: IssuePreviewRead | undefined; now?: number; kept?: boolean }): IssuesView<NonNullable<IssuePreviewRead["preview"]>> {
  const covered = !!a.data && (!a.data.repos || a.data.repos.some((r) => sameName(r, a.repo)));
  const failed = a.failed || !!a.data?.errors.length;
  if (covered && a.kept) return { kind: "kept" };
  if (covered && !failed) return { kind: "full" };
  const p = a.preview && sameName(a.preview.repo, a.repo) ? a.preview.preview : null;
  if (p && (a.now ?? Date.now()) - Date.parse(p.at) <= PREVIEW_MAX_AGE_MS) return { kind: "preview", preview: p };
  return (a.loading || (!!a.data && !covered)) && !failed ? { kind: "loading" } : { kind: "none" };
}
