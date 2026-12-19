// The shared anatomy of every APM panel: title, group frame, row and meta line. A leaf module: it imports no panel.
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { VendorMark } from "./Agents";
import { Press, TABULAR, useUi } from "./kit";
import { useAnimatedNumber } from "./motion";
import { optical, radius, space, type } from "./tokens";
import type { Vendor } from "./vendor-icons";

export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

// A panel title; a numeric count eases to its new value and never animates on mount.
export function Title({ text, count, right }: { text: string; count?: number | string; right?: ReactNode }) {
  const { c } = useUi();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], minHeight: 28 }}>
      <Text accessibilityRole="header" style={{ fontSize: type.section.fontSize, lineHeight: type.section.lineHeight, fontWeight: type.section.fontWeight, color: c.foreground }}>{text}</Text>
      {typeof count === "number" ? <CountText value={count} /> : count !== undefined ? <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>{count}</Text> : null}
      <View style={{ flex: 1 }} />
      {right}
    </View>
  );
}
function CountText({ value }: { value: number }) {
  const { c, reduceMotion } = useUi();
  const shown = useAnimatedNumber(value, reduceMotion);
  return <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>{shown}</Text>;
}
export function Group({ children, outline }: { children: ReactNode; outline?: string }) {
  const { c } = useUi();
  return <View style={{ backgroundColor: c.surface1, borderRadius: radius.panel, borderWidth: 1, borderColor: outline ?? c.border, overflow: "hidden" }}>{children}</View>;
}
// The one row anatomy of every panel: icon, then title (with a tag) and meta on the left, actions on the right (under the text
// on compact). `children` is extra content under the line (a meter, a body); a row without icon or title is just a padded box.
export function Row({ children, first, highlight, onPress, label, role = "button", checked, expanded, icon, vendor, iconColor, title, strike, tag, tagColor, meta, metaColor, right }: {
  children?: ReactNode; first?: boolean; highlight?: boolean; onPress?(): void; label?: string; role?: "button" | "checkbox"; checked?: boolean; expanded?: boolean;
  icon?: string; vendor?: Vendor | null; iconColor?: string; title?: ReactNode; strike?: boolean; tag?: string; tagColor?: string; meta?: string; metaColor?: string; right?: ReactNode;
}) {
  const { c, compact } = useUi();
  const style = { paddingHorizontal: space[4], paddingVertical: space[3], gap: space[2], borderTopWidth: first ? 0 : 1, borderColor: c.border, minHeight: compact ? 48 : 44, ...(highlight ? { backgroundColor: c.surface2 } : null) } as const;
  const line = icon || title !== undefined || right ? (
    <View style={{ flexDirection: compact && right ? "column" : "row", alignItems: compact && right ? "stretch" : "center", gap: space[2] }}>
      <View style={{ flex: compact && right ? undefined : 1, flexDirection: "row", gap: space[3], minWidth: 0 }}>
        {icon ? <View style={{ paddingTop: optical }}>{vendor ? <VendorMark vendor={vendor} size={16} /> : <Icon name={icon} size={16} color={iconColor ?? c.foregroundMuted} />}</View> : null}
        <View style={{ flex: 1, gap: space[1], minWidth: 0 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2] }}>
            {typeof title === "string"
              ? <Text numberOfLines={expanded ? undefined : 2} style={{ flexShrink: 1, fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: strike ? c.foregroundMuted : c.foreground, textDecorationLine: strike ? "line-through" : "none" }}>{title}</Text>
              : title}
            {tag ? <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.meta.fontSize, fontWeight: "500", color: tagColor ?? c.foregroundMuted }}>{tag}</Text> : null}
          </View>
          {meta ? <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: metaColor ?? c.foregroundMuted }}>{meta}</Text> : null}
        </View>
      </View>
      {right ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2], paddingLeft: compact && icon ? space[7] - space[1] : 0 }}>{right}</View> : null}
    </View>
  ) : null;
  const body = <>{line}{children}</>;
  if (!onPress) return <View style={style}>{body}</View>;
  return (
    <Press accessibilityRole={role} accessibilityLabel={label} accessibilityState={checked !== undefined ? { checked } : expanded !== undefined ? { expanded } : undefined} onPress={onPress}
      style={style}>{body}</Press>
  );
}
export const Meta = ({ text }: { text: string }) => {
  const { c } = useUi();
  return <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{text}</Text>;
};
