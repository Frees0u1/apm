// The quick filter of Needs you (docs/design.md 2.3): chips over the categories the server gives each item
// (shared/for-you.mjs). Pure and node-importable, so test/needs-you.test.ts runs it. It counts and filters by the
// server `category` only; it decides no category itself.
import { countNeedsYou } from "../shared/for-you.mjs";
import type { ForYou, ForYouItem, SupervisorCardState, SupervisorCardStatus } from "../shared/panel.ts";
import type { PermissionDecision, PermissionScope } from "../shared/permission-panel.ts";
import type { MessageKey, Translate, Translator } from "./i18n/index.ts";

export function actionsLocked(source: { stale?: boolean; inboxStale?: boolean }) {
  return !!(source.stale || source.inboxStale);
}

export type NeedsYouModel = ForYou["needsYou"];
type NeedsCategory = ForYouItem["category"];
export type NeedsFilter = "all" | NeedsCategory;
type NeedsCounts = Record<NeedsCategory, number>;
// What a model carries: `followUp` is absent in a model from a server with no follow-up part.
type ModelCounts = Omit<NeedsCounts, "followUp"> & { followUp?: number };

// The chips after All, in their order, and the short tag each card shows.
// The labels are catalog keys: a component translates them with `useT()` while it renders.
const NEEDS_CHIPS: readonly { key: NeedsCategory; labelKey: MessageKey }[] = [
  { key: "pr", labelKey: "needsYou.filter.prs" },
  { key: "question", labelKey: "needsYou.filter.questions" },
  { key: "approval", labelKey: "needsYou.filter.approvals" },
  { key: "run", labelKey: "needsYou.filter.runs" },
  { key: "followUp", labelKey: "needsYou.filter.followUps" },
];
export const CATEGORY_TAG: Record<NeedsCategory, MessageKey> = { pr: "needsYou.tag.pr", question: "needsYou.tag.question", approval: "needsYou.tag.approval", run: "needsYou.tag.run", followUp: "needsYou.tag.followUp" };

export const NO_COUNTS: NeedsCounts = { pr: 0, question: 0, approval: 0, run: 0, followUp: 0 };

// The counts of several repositories' models together.
export const sumCounts = (all: readonly ModelCounts[]): NeedsCounts =>
  all.reduce<NeedsCounts>((sum, n) => ({ pr: sum.pr + n.pr, question: sum.question + n.question, approval: sum.approval + n.approval, run: sum.run + n.run, followUp: sum.followUp + (n.followUp ?? 0) }), NO_COUNTS);

// The filter row and the active filter. All (the total) leads, then one chip per category with a count above 0. With
// fewer than two such categories there is no row and All is active. A selection whose category has no item is All.
export function needsFilter(counts: NeedsCounts, selected: NeedsFilter): { chips: { key: NeedsFilter; labelKey: MessageKey; count: number }[]; active: NeedsFilter } {
  const present = NEEDS_CHIPS.filter((c) => counts[c.key] > 0);
  if (present.length < 2) return { chips: [], active: "all" };
  const total = present.reduce((n, c) => n + counts[c.key], 0);
  const active = selected !== "all" && counts[selected] > 0 ? selected : "all";
  return { chips: [{ key: "all", labelKey: "common.all", count: total }, ...present.map((c) => ({ key: c.key, labelKey: c.labelKey, count: counts[c.key] }))], active };
}

// The model without the items `drop` names (an answered card, a PR the user just acted on). The counts and the total are
// counted again from the items left (`countNeedsYou`: a pending or handled supervisor card adds nothing). The same model when nothing goes.
export function dropNeeds(model: NeedsYouModel, drop: (it: ForYouItem) => boolean): NeedsYouModel {
  const items = model.items.filter((it) => !drop(it));
  if (items.length === model.items.length) return model;
  return { ...model, items, ...countNeedsYou(items) };
}

// The autopilot supervisor tag of one card (docs/design.md 9.3.1): the server derives the state (shared/for-you.mjs); the
// client only maps it to a label, an icon and a color token. `emphasis` marks the two states that need a look: a 3 px
// accent bar and a tag border.
type SupervisorTone = "foreground" | "foregroundMuted" | "statusSuccess" | "statusWarning" | "statusDanger";
export const SUPERVISOR_STATUS_TAG: Record<SupervisorCardState, { labelKey: MessageKey; icon: string; tone: SupervisorTone; emphasis: boolean }> = {
  pending: { labelKey: "supervisor.status.pending", icon: "Clock", tone: "foreground", emphasis: false },
  "out-of-scope": { labelKey: "supervisor.status.outOfScope", icon: "Minus", tone: "foregroundMuted", emphasis: false },
  handled: { labelKey: "supervisor.status.handled", icon: "CircleCheck", tone: "statusSuccess", emphasis: false },
  escalated: { labelKey: "supervisor.status.escalated", icon: "TriangleAlert", tone: "statusWarning", emphasis: true },
  failed: { labelKey: "supervisor.status.failed", icon: "CircleX", tone: "statusDanger", emphasis: true },
};

// Tier 2 of the row tags (docs/design.md 2.3): the category shows as muted text only when the row icon does not already
// name it. The PR icon names a PR, and a merge hold is a PR too, so a PR row shows no category tag.
export const showsCategoryTag = (category: NeedsCategory): boolean => category !== "pr";

// A PR row whose supervisor status is Handled shows the approved state: a tier 1 label "Approved", no Review button
// (a quiet Open stays), and no "Awaiting approval" reason in the meta line, which the label now says.
export const prRowApproved = (status: SupervisorCardStatus | undefined): boolean => status?.state === "handled";
export const prRowReason = (it: { reason: string; code?: string | null }, status: SupervisorCardStatus | undefined): string =>
  prRowApproved(status) && (it.code === "awaiting-approval" || it.code === "stale-approval") ? "" : it.reason;

// The note of a status in the language of the board: the localized `noteMsg` when the server sent one, else `note`.
export const supervisorNoteText = (status: SupervisorCardStatus, t: Translate | Translator): string | null => {
  if (!status.note) return null;
  return "message" in t ? t.message(status.noteMsg, status.note) : status.note;
};

// The meta parts of a handled row before the age: the summary (when the row shows it), then the status note. The engine
// builds the summary as "<option label>: <note>", or the bare label when there is no note, and sends the same note in
// the status. The note is left out when the summary already holds it: equal to it, or ending with ": <note>".
export const handledMeta = (summary: string | null, showSummary: boolean, status: SupervisorCardStatus | undefined, t: Translate | Translator): string[] => {
  const raw = status?.note ?? null;
  const held = !!raw && !!summary && (summary === raw || summary.endsWith(`: ${raw}`));
  const note = status && !held ? supervisorNoteText(status, t) : null;
  return [showSummary ? summary : null, note].filter((p): p is string => !!p);
};

// The accessible name of a tag: the label, then the note when there is one. `approved` names a handled PR row "Approved".
export const supervisorTagLabel = (status: SupervisorCardStatus, t: Translate | Translator, approved = false): string => {
  const state = t(approved ? "supervisor.status.approved" : SUPERVISOR_STATUS_TAG[status.state].labelKey);
  const note = supervisorNoteText(status, t);
  return note ? t("supervisor.tag.aboutNote", { state, note }) : t("supervisor.tag.about", { state });
};

// A decision card hides the status note only when a visible choice shows the same reason in its recommendation mark. The mark
// is not visible for the close option (`mark` is null).
export const hideNoteForMark = (note: string | null | undefined, mark: { why?: string | null } | null): boolean =>
  !!note && !!mark && note === mark.why;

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

// The entry editor of a permission card ("Always allow", edited before it saves). The form starts at what Always allow saves
// (the proposed pattern, an allow for the run's role, kept on this machine). Pure, so the Save gate is testable.
export type EntryForm = { pattern: string; decision: PermissionDecision; role: string; scope: PermissionScope };
export const entryFormOf = (q: { pattern: string | null; role: string }): EntryForm => ({ pattern: q.pattern ?? "", decision: "allow", role: q.role, scope: "local" });
// The run's role, then every role. A run of the role `*` has the one choice.
export const entryRoles = (role: string): string[] => (role === "*" ? ["*"] : [role, "*"]);
// The engine refuses a repository entry for every role, so choosing every role moves a repository scope back to local.
export const patchEntryForm = (f: EntryForm, patch: Partial<EntryForm>): EntryForm => {
  const next = { ...f, ...patch };
  return next.role === "*" && next.scope === "repo" ? { ...next, scope: "local" } : next;
};
// What the match count depends on. The scope does not change it.
export const entryMatchKey = (f: EntryForm) => `${f.role}\u0000${f.pattern.trim()}\u0000${f.decision}`;
// The last answer of the match read, with the key it was asked for.
export type EntryMatch = { key: string; coversRequest: boolean | null; count: number } | { key: string; error: string };
// Save needs a pattern and an answer for the current key that says the pattern covers the request. A late answer for an older
// key, a failed read and a count still loading all keep it off.
export const entrySaveReady = (f: EntryForm, match: EntryMatch | null): boolean =>
  !!f.pattern.trim() && match?.key === entryMatchKey(f) && "coversRequest" in match && match.coversRequest === true;
// The respond fields of Save: all four, with the pattern trimmed.
export const entryRespondFields = (f: EntryForm) => ({ pattern: f.pattern.trim(), decision: f.decision, role: f.role, scope: f.scope });
