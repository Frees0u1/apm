// The review sheet footer layout (docs/design.md 2.3.2). The measured footer width picks it, never the window's compact flag.
//   labels:  one row. The left group (Take over, Open on GitHub) has icons and labels, the decision group is at the right edge.
//   icons:   one row. The left group shows icons only.
//   stacked: the left group on its own line above the decision row, which gets the full width.
export type FooterMode = "labels" | "icons" | "stacked";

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
