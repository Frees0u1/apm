// The review sheet footer layout (docs/design.md 2.3.2). The measured footer width picks it, never the window's compact flag.
//   labels:  one row. The left group (Take over, Open on GitHub) has icons and labels, the decision group is at the right edge.
//   icons:   one row. The left group shows icons only.
//   stacked: the left group on its own line above the decision row, which gets the full width.
type FooterMode = "labels" | "icons" | "stacked";

// All widths are in px. `labels`, `icons` and `decision` are the natural widths of the groups, measured on hidden copies, so
// they do not depend on the mode that is drawn: the mode cannot flip back and forth. `decision` is 0 when no decision shows.
// `avail` is 0 until the footer has been measured; the first layout then draws the labels.
export function footerMode(m: { avail: number; labels: number; icons: number; decision: number; gap: number }): FooterMode {
  if (m.avail <= 0) return "labels";
  const need = (left: number) => (m.decision > 0 ? left + m.gap + m.decision : left);
  if (need(m.labels) <= m.avail) return "labels";
  if (need(m.icons) <= m.avail || m.decision <= 0) return "icons";
  return "stacked";
}

// Pure width-fit rule for a Tasks card's single-row footer (docs/design.md 2.2.2).
// No React Native imports: loaded by both client/TaskBoard.tsx and Node unit tests.

const DEFAULT_COLUMN_WIDTH = 272;
const COMPACT_CARD_INNER_WIDTH = 306;
// Card border (1 px) + horizontal padding (14 px) on both sides (client/kit.tsx Card board).
const CARD_CHROME_WIDTH = 30;

const CJK_OR_WIDE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;

type FooterFitInput = {
  innerWidth: number;
  numberText: string;
  moveLabel: string | null;
  primaryLabel: string | null;
  shownAgents: number;
  hiddenAgents: number;
  touch: boolean;
  compact: boolean;
};

// The wider of two labels by estimated width, so a control that swaps labels (Move, Moving…) is measured once.
export function widerLabel(a: string, b: string): string {
  return estimateTextWidth(b) > estimateTextWidth(a) ? b : a;
}

export function defaultCardInnerWidth(compact: boolean, columnWidth = DEFAULT_COLUMN_WIDTH): number {
  return compact ? COMPACT_CARD_INNER_WIDTH : Math.max(0, columnWidth - CARD_CHROME_WIDTH);
}

// Conservative character-width estimate at 12 px (type.meta) so en and zh-CN rows move AgentRow before wrapping.
function estimateTextWidth(text: string, fontSize = 12): number {
  let width = 0;
  for (const ch of text) {
    if (ch === " ") width += fontSize * 0.35;
    else if (CJK_OR_WIDE.test(ch)) width += fontSize * 1.05;
    else width += fontSize * 0.62;
  }
  return Math.ceil(width);
}

// Matches AgentRow geometry in client/Agents.tsx (sm=24 wide with gap 12 and 10 px padding; md=28 touch with gap 10, 12 px padding, minWidth 44).
function estimateAgentRowWidth(shownAgents: number, hiddenAgents: number, touch: boolean): number {
  if (shownAgents <= 0) return 0;
  const items = shownAgents + (hiddenAgents > 0 ? 1 : 0);
  let plusExtra = 0;
  if (hiddenAgents >= 10) plusExtra = 8;
  else if (hiddenAgents > 0) plusExtra = 4;
  if (touch) {
    const raw = 12 + items * 28 + (items - 1) * 10 + plusExtra;
    return Math.max(44, raw);
  }
  return 10 + items * 24 + (items - 1) * 12 + plusExtra;
}

export function estimateFooterWidth(input: FooterFitInput): { total: number; withoutAgents: number } {
  const outerGap = 8;
  const actionGap = input.compact ? 10 : 8;
  const numberW = estimateTextWidth(input.numberText);
  // Move button: text + 2 px gap + 14 px chevron + horizontal padding (8 px wide, 16 px touch), minWidth 44 on touch.
  const moveW = input.moveLabel === null
    ? 0
    : Math.max(input.touch ? 44 : 0, estimateTextWidth(input.moveLabel) + 2 + 14 + (input.touch ? 16 : 8));
  // Primary button: text + horizontal padding (16 px wide, 24 px compact), minWidth 44 on touch.
  const primaryW = input.primaryLabel === null
    ? 0
    : Math.max(input.touch ? 44 : 0, estimateTextWidth(input.primaryLabel) + (input.compact ? 24 : 16));
  const agentsW = estimateAgentRowWidth(input.shownAgents, input.hiddenAgents, input.touch);

  const rightWithoutAgents = moveW + primaryW + (moveW > 0 && primaryW > 0 ? actionGap : 0);
  const withoutAgents = numberW + (rightWithoutAgents > 0 ? outerGap + rightWithoutAgents : 0);

  const rightWithAgents = agentsW
    + (agentsW > 0 && rightWithoutAgents > 0 ? actionGap : 0)
    + rightWithoutAgents;
  const total = numberW + (rightWithAgents > 0 ? outerGap + rightWithAgents : 0);

  return { total, withoutAgents };
}

// Deterministic overflow rule: AgentRow stays in the footer row only when the full row fits inside the card's inner width.
// When it does not fit, IssueCard moves AgentRow to its own row above the footer so the footer remains one row.
export function footerFitsAgents(input: FooterFitInput): boolean {
  if (input.shownAgents <= 0) return false;
  return estimateFooterWidth(input).total <= input.innerWidth;
}
