// The chips on a Tasks card (docs/design.md 2.2.2): what an issue is and how urgent it is, from the data
// the board already reads (its labels and native issue type). Pure: the card draws the list this returns.
import type { RepoLabel } from "./request.ts";

export type ChipKind = "priority" | "size" | "type" | "mode";
// emphasis: 0 is the repository's first (highest) priority, 1 its second; the card draws those two in a color
// family and the rest outlined. Always null for the other kinds.
export type Chip = { kind: ChipKind; text: string; emphasis: 0 | 1 | null };
export type Chips = { shown: Chip[]; more: Chip[] };

// Most important first: priority, then size, issue type, mode. Within a group, the repository's own label order.
export const MAX_CHIPS = 3;

// "Priority:P0" is drawn "P0": the group's key adds nothing on a card that already says what the chip is.
export const chipText = (label: string) => label.replace(/^[A-Za-z][\w -]*:\s*/, "") || label;

// labels: the issue's label names; issueType: its native type or null; repoLabels: the repository's labels with their
// groups, listed highest priority first (a repository without a group simply gets no chip for it); skip: the stage chip
// the card already shows, so a mode chip with the same text is left out.
// At most `max` chips are shown; the rest are returned in `more` (the card's "+N").
export function issueChips(labels: readonly string[], issueType: string | null, repoLabels: readonly RepoLabel[], skip: string | null = null, max = MAX_CHIPS): Chips {
  const has = new Set(labels);
  const inGroup = (group: RepoLabel["group"]) => repoLabels.filter((l) => l.group === group && has.has(l.name));
  const all: Chip[] = [];
  const ranked = repoLabels.filter((l) => l.group === "priority");
  for (const l of inGroup("priority")) {
    const rank = ranked.indexOf(l);
    all.push({ kind: "priority", text: chipText(l.name), emphasis: rank === 0 ? 0 : rank === 1 ? 1 : null });
  }
  // A bare "M" says little: keep a size's key, "Size M".
  for (const l of inGroup("size")) all.push({ kind: "size", text: l.name.replace(/:\s*/, " "), emphasis: null });
  if (issueType) all.push({ kind: "type", text: issueType, emphasis: null });
  // Manual is shown as its own dedicated badge on cards, so it is not duplicated (or hidden under +N) in the chip row.
  for (const l of inGroup("mode")) if (l.name !== "Manual" && chipText(l.name) !== skip) all.push({ kind: "mode", text: chipText(l.name), emphasis: null });
  const n = Math.max(0, max);
  return { shown: all.slice(0, n), more: all.slice(n) };
}

// The chips the Tasks card draws: every priority, the size and Design. Issue type and other modes stay off the card.
// When a stage chip is shown (e.g. Design during an optimistic move to DesignReview), omit any matching tag to avoid duplicates.
export const cardTags = (chips: Chips, stage: string | null = null): Chip[] =>
  [...chips.shown, ...chips.more].filter((x) =>
    (x.kind === "priority" || x.kind === "size" || (x.kind === "mode" && x.text === "Design")) &&
    (stage === null || x.text !== stage));

// The Planned chip: the issue holds a current plan (`Issue.planned`) and no work was dispatched yet. It clears at once when
// the card moves to a working state (a Start now or a drag changes `state` before the list reads again), and a task
// breakdown parent shows its progress line instead.
export const DISPATCHED_STATES = ["Working", "DesignReview", "PendingReview"];
export const showPlannedTag = (issue: { planned: boolean; breakdown: unknown; state: string | null }): boolean =>
  issue.planned && issue.breakdown === null && !(issue.state !== null && DISPATCHED_STATES.includes(issue.state));
