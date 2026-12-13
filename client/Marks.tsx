import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, type ReactNode } from "react";
import { Animated, Text, View } from "react-native";
import { TABULAR, useUi } from "./kit";
import { springTo, useAnimatedValue } from "./motion";
import { isDarkSurface, parse, type Family } from "./tint";
import { stateIcon, type StateShape } from "./state-icon";
import { radius, type } from "./tokens";

// The state icon (client/state-icon.ts): its shape tells the state, the family's hue adds to it. `label` names the state for
// screen readers; without one the mark is decorative (a pill whose text already names it). `color` overrides the hue, for a
// mark on an inverted fill. A host theme whose surface cannot be read gets a neutral gray.
export function StateMark({ shape, family, label, size = 16, color }: { shape: StateShape; family: Family | null; label?: string; size?: number; color?: string }) {
  const { base } = useUi();
  const known = !!parse(base.surface0);
  return (
    <View accessible={!!label} accessibilityRole={label ? "image" : undefined} accessibilityLabel={label} style={{ width: size, height: size }}>
      <Icon icon={stateIcon(shape, family, isDarkSurface(base.surface0), color ?? (known ? undefined : "#8a8a8a"))} size={size} />
    </View>
  );
}

// shrink: one line that gives way before the controls beside it (a long owner/name tag next to agent avatars).
export function Meta({ children, label, shrink }: { children: ReactNode; label?: string; shrink?: boolean }) {
  const { c } = useUi();
  return (
    <Text accessibilityLabel={label} numberOfLines={shrink ? 1 : undefined}
      style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR, flexShrink: shrink ? 1 : undefined }}>
      {children}
    </Text>
  );
}

// The drop highlight of a cell: a layer behind the cards (fill and outline) whose opacity springs on `snap`.
export function DropGlow({ on, fill, border }: { on: boolean; fill: string; border: string }) {
  const o = useAnimatedValue(0);
  useEffect(() => { springTo(o, on ? 1 : 0, "snap"); }, [on, o]);
  return (
    <Animated.View pointerEvents="none"
      style={{ position: "absolute", top: -1, left: -1, right: -1, bottom: -1, borderRadius: radius.panel, borderWidth: 1, borderColor: border, backgroundColor: fill, opacity: o }} />
  );
}
