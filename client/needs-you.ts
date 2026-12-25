// The quick filter of Needs you (docs/design.md 2.3): chips over the categories the server gives each item
// (shared/for-you.mjs). Pure and node-importable, so test/needs-you.test.ts runs it. It counts and filters by the
// server `category` only; it decides no category itself.
import type { ForYou, ForYouItem, SupervisorCardState, SupervisorCardStatus } from "../shared/panel.ts";

export type NeedsYouModel = ForYou["needsYou"];
type NeedsCategory = ForYouItem["category"];
export type NeedsFilter = "all" | NeedsCategory;
type NeedsCounts = Record<NeedsCategory, number>;

// The chips after All, in their order, and the short tag each card shows.
const NEEDS_CHIPS: readonly { key: NeedsCategory; label: string }[] = [
  { key: "pr", label: "PRs" },
  { key: "question", label: "Questions" },
  { key: "approval", label: "Approvals" },
  { key: "run", label: "Runs" },
];
export const CATEGORY_TAG: Record<NeedsCategory, string> = { pr: "PR", question: "Question", approval: "Approval", run: "Run" };

export const NO_COUNTS: NeedsCounts = { pr: 0, question: 0, approval: 0, run: 0 };

// The counts of several repositories' models together.
export const sumCounts = (all: readonly NeedsCounts[]): NeedsCounts =>
  all.reduce<NeedsCounts>((sum, n) => ({ pr: sum.pr + n.pr, question: sum.question + n.question, approval: sum.approval + n.approval, run: sum.run + n.run }), NO_COUNTS);

// The filter row and the active filter. All (the total) leads, then one chip per category with a count above 0. With
// fewer than two such categories there is no row and All is active. A selection whose category has no item is All.
export function needsFilter(counts: NeedsCounts, selected: NeedsFilter): { chips: { key: NeedsFilter; label: string; count: number }[]; active: NeedsFilter } {
  const present = NEEDS_CHIPS.filter((c) => counts[c.key] > 0);
  if (present.length < 2) return { chips: [], active: "all" };
  const total = present.reduce((n, c) => n + counts[c.key], 0);
  const active = selected !== "all" && counts[selected] > 0 ? selected : "all";
  return { chips: [{ key: "all", label: "All", count: total }, ...present.map((c) => ({ key: c.key, label: c.label, count: counts[c.key] }))], active };
}

// The model without the items `drop` names (an answered card, a PR the user just acted on). The counts and the total are
// counted again from the server `category` of the items left. The same model when nothing goes.
export function dropNeeds(model: NeedsYouModel, drop: (it: ForYouItem) => boolean): NeedsYouModel {
  const items = model.items.filter((it) => !drop(it));
  if (items.length === model.items.length) return model;
  const counts = { ...NO_COUNTS };
  for (const it of items) counts[it.category]++;
  return { ...model, items, counts, total: items.length };
}

// The autopilot supervisor tag of one card (docs/design.md 9.3.1): the server derives the state (shared/for-you.mjs); the
// client only maps it to a label, an icon and a color token. `emphasis` marks the two states that need a look: a 3 px
// accent bar and a tag border.
type SupervisorTone = "foreground" | "foregroundMuted" | "statusSuccess" | "statusWarning" | "statusDanger";
export const SUPERVISOR_STATUS_TAG: Record<SupervisorCardState, { label: string; icon: string; tone: SupervisorTone; emphasis: boolean }> = {
  pending: { label: "Pending", icon: "Clock", tone: "foreground", emphasis: false },
  "out-of-scope": { label: "Out of scope", icon: "Minus", tone: "foregroundMuted", emphasis: false },
  handled: { label: "Handled", icon: "CircleCheck", tone: "statusSuccess", emphasis: false },
  escalated: { label: "Escalated", icon: "TriangleAlert", tone: "statusWarning", emphasis: true },
  failed: { label: "Failed", icon: "CircleX", tone: "statusDanger", emphasis: true },
};

// The accessible name of a tag: the label, then the note when there is one.
export const supervisorTagLabel = (status: SupervisorCardStatus): string => {
  const label = `Supervisor: ${SUPERVISOR_STATUS_TAG[status.state].label}`;
  return status.note ? `${label}. ${status.note}` : label;
};

// A decision card hides the status note only when a visible choice shows the same reason in its recommendation mark. The mark
// is not visible for the close option (`mark` is null) or for a workflow option under the closed Show actions panel.
export const hideNoteForMark = (note: string | null | undefined, mark: { why?: string | null } | null, inWorkflowPanel: boolean): boolean =>
  !!note && !!mark && !inWorkflowPanel && note === mark.why;

// The older `Supervisor: <note>` line of a held ask shows only when the status does not already show that note.
export const showLegacySupervisorNote = (askNote: string | null | undefined, status: SupervisorCardStatus | undefined): boolean =>
  !!askNote && !(status?.note && status.note === askNote);

// The key of one PR across repositories.
export const prKey = (repo: string, pr: number) => `${repo.toLowerCase()}#${pr}`;
// The PRs that Needs you shows (PR and merge-hold items): the For you list sections leave them out, so no PR shows twice.
export const needsPrKeys = (sources: readonly { repo: string; needsYou: NeedsYouModel | null }[]): Set<string> =>
  new Set(sources.flatMap((s) => (s.needsYou?.items ?? []).flatMap((it) => (it.kind === "pr" || it.kind === "mergeHold" ? [prKey(s.repo, it.pr)] : []))));

// The items of the active filter, in the server order. `categoryOf` reads the server category of one item.
export const filterNeeds = <T>(items: readonly T[], active: NeedsFilter, categoryOf: (item: T) => NeedsCategory): T[] =>
  active === "all" ? [...items] : items.filter((i) => categoryOf(i) === active);
