// The title row of the Agents tab (docs/board.md "Content width", docs/design.md 10), one for Full flow and Lite: full width,
// the `Agents` heading at the toolbar's left edge, the mode switch right beside it, and the mode's own controls at the right
// end (the Live tag and Full screen in Full flow; none in Lite). The padding and the minimum height are the same in both
// modes and the row is taller than its tallest control, so a mode switch moves neither the heading nor the switch.
// The heading and the switch never shrink. On a narrow phone the controls at the right end give way first: the tag's label
// shortens, and when even the controls' fixed parts do not fit, they wrap to a second line. The
// heading and the switch are one group as tall as the row's inner height, so the first line has that one height and sits
// at the top padding with one line or two: the heading and the switch do not move when only Full flow wraps.
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { useT } from "./i18n";
import { useUi } from "./kit";
import { space, type } from "./tokens";

const AGENTS_SWITCH_WIDTH = { compact: 128, wide: 176 } as const;
// Taller than the tallest control in the row (the 40 px touch IconButton) plus the vertical padding.
const AGENTS_TITLE_ROW_HEIGHT = { compact: 48, wide: 52 } as const;
// The first line's height: the row's height less the vertical padding.
const AGENTS_TITLE_LINE_HEIGHT = { compact: AGENTS_TITLE_ROW_HEIGHT.compact - 2 * space[1], wide: AGENTS_TITLE_ROW_HEIGHT.wide - 2 * space[1] } as const;
// The least room the right-end controls take on the first line: the mode tag's frame with no label (border, padding, lamp,
// gaps and the × icon, about 50), the gap, and the 40 px touch Full screen button. With less room they wrap.
const CONTROLS_MIN = 100;

export function AgentsTitleRow({ modeSwitch, children }: { modeSwitch?: ReactNode; children?: ReactNode }) {
  const { c, compact } = useUi();
  const t = useT();
  // The first line starts at the top padding (alignContent) and is the row's inner height (the group's minHeight), with one line or two.
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", alignContent: "flex-start", columnGap: space[2], rowGap: space[1], paddingHorizontal: compact ? space[3] : space[4], paddingVertical: space[1], minHeight: compact ? AGENTS_TITLE_ROW_HEIGHT.compact : AGENTS_TITLE_ROW_HEIGHT.wide }}>
      <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", columnGap: space[2], minHeight: compact ? AGENTS_TITLE_LINE_HEIGHT.compact : AGENTS_TITLE_LINE_HEIGHT.wide }}>
        <Text accessibilityRole="header" numberOfLines={1} style={{ flexShrink: 0, fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: "700", color: c.foreground }}>{t("agents.title")}</Text>
        {modeSwitch ? <View style={{ flexShrink: 0, width: compact ? AGENTS_SWITCH_WIDTH.compact : AGENTS_SWITCH_WIDTH.wide }}>{modeSwitch}</View> : null}
      </View>
      {children ? <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: CONTROLS_MIN, minWidth: 0, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space[2] }}>{children}</View> : null}
    </View>
  );
}
