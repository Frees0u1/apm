// The title row of the Agents tab (docs/board.md "Content width", docs/design.md 10), one for Full flow and Lite: full width,
// the `Agents` heading at the toolbar's left edge, the mode switch right beside it, and the mode's own controls at the right
// end (Live or Replay and Full screen in Full flow; none in Lite). The padding and the minimum height are the same in both
// modes and the row is taller than its tallest control, so a mode switch moves neither the heading nor the switch.
// The heading and the switch never shrink; on a narrow phone only the controls at the right end give way.
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { useUi } from "./kit";
import { space, type } from "./tokens";

export const AGENTS_SWITCH_WIDTH = { compact: 128, wide: 176 } as const;
// Taller than the tallest control in the row (the 40 px touch IconButton) plus the vertical padding.
export const AGENTS_TITLE_ROW_HEIGHT = { compact: 48, wide: 52 } as const;

export function AgentsTitleRow({ modeSwitch, children }: { modeSwitch?: ReactNode; children?: ReactNode }) {
  const { c, compact } = useUi();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], paddingHorizontal: compact ? space[3] : space[4], paddingVertical: space[1], minHeight: compact ? AGENTS_TITLE_ROW_HEIGHT.compact : AGENTS_TITLE_ROW_HEIGHT.wide }}>
      <Text accessibilityRole="header" numberOfLines={1} style={{ flexShrink: 0, fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: "700", color: c.foreground }}>Agents</Text>
      {modeSwitch ? <View style={{ flexShrink: 0, width: compact ? AGENTS_SWITCH_WIDTH.compact : AGENTS_SWITCH_WIDTH.wide }}>{modeSwitch}</View> : null}
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space[2] }}>{children}</View>
    </View>
  );
}
