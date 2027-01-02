// The shared anatomy of every APM panel: title, group frame, row and meta line. A leaf module: it imports no panel.
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Platform, Text, View } from "react-native";
import { VendorMark } from "./Agents";
import { stampLabel, type Stamp } from "./approved-stamp";
import { StampLayer } from "./ApprovedStamp";
import { useT } from "./i18n";
import { Press, TABULAR, useUi } from "./kit";
import { useAnimatedNumber } from "./motion";
import { optical, radius, space, type } from "./tokens";
import type { Vendor } from "./vendor-icons";

// A panel title; a numeric count eases to its new value and never animates on mount.
export function Title({ text, count, beside, right }: { text: string; count?: number | string; beside?: ReactNode; right?: ReactNode }) {
  const { c } = useUi();
  let countEl: ReactNode = null;
  if (typeof count === "number") countEl = <CountText value={count} />;
  else if (count !== undefined) countEl = <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>{count}</Text>;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], minHeight: 28 }}>
      <Text accessibilityRole="header" style={{ fontSize: type.section.fontSize, lineHeight: type.section.lineHeight, fontWeight: type.section.fontWeight, color: c.foreground }}>{text}</Text>
      {countEl}
      {beside}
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

// The width of the accent bar; the row takes it from its left padding so the content stays aligned with other rows.
const ACCENT_BAR = 3;

type RowProps = {
  children?: ReactNode; first?: boolean; dense?: boolean; highlight?: boolean; onPress?(): void; label?: string; role?: "button" | "checkbox"; checked?: boolean; expanded?: boolean;
  icon?: string; vendor?: Vendor | null; iconColor?: string; iconLabel?: string; title?: ReactNode; strike?: boolean; tag?: string; tagColor?: string; meta?: string; metaColor?: string; right?: ReactNode;
  // A 3 px bar on the left edge, and a node (the supervisor status tag) beside the tag.
  accentColor?: string; statusTag?: ReactNode;
  // The Approved stamp behind the row (client/ApprovedStamp.tsx); the row's screen reader text says who approved.
  stamp?: Stamp | null; stampAnimate?: boolean;
};

function rowMinHeight(dense: boolean | undefined, pressable: boolean, compact: boolean) {
  if (!dense) return compact ? 48 : 44;
  if (!pressable) return 34;
  return compact ? 44 : 36;
}

function rowState(checked: boolean | undefined, expanded: boolean | undefined) {
  if (checked !== undefined) return { checked };
  if (expanded !== undefined) return { expanded };
  return undefined;
}

function rowHeader(p: RowProps) {
  if (p.dense) return p.icon || p.title !== undefined || p.meta !== undefined || p.right ? <DenseRowLine {...p} /> : null;
  return p.icon || p.title !== undefined || p.right ? <RowLine {...p} /> : null;
}

// The one row anatomy of every panel: icon, then title (with a tag) and meta on the left, actions on the right (under the text
// on compact). `children` is extra content under the line (a meter, a body); a row without icon or title is just a padded box.
// `dense` renders a compact one-line key-value row for secondary static facts.
export function Row(p: RowProps) {
  const { c, compact } = useUi();
  const minHeight = rowMinHeight(p.dense, Boolean(p.onPress), compact);
  const style = { paddingHorizontal: space[4], paddingVertical: p.dense ? space[2] : space[3], gap: space[2], borderTopWidth: p.first ? 0 : 1, borderColor: c.border, ...(p.accentColor ? { borderTopColor: c.border, borderLeftWidth: ACCENT_BAR, borderLeftColor: p.accentColor, paddingLeft: space[4] - ACCENT_BAR } : null), minHeight, justifyContent: p.dense ? "center" : undefined, ...(p.highlight ? { backgroundColor: c.surface2 } : null) } as const;
  const t = useT();
  const stamped = p.stamp ? <StampLayer stamp={p.stamp} label={stampLabel(p.stamp, t)} animate={p.stampAnimate} /> : null;
  const body = <>{stamped}{rowHeader(p)}{p.children}</>;
  if (!p.onPress) return <View style={p.stamp ? { ...style, position: "relative", overflow: "hidden" } : style}>{body}</View>;
  return <Press accessibilityRole={p.role ?? "button"} accessibilityLabel={p.label} accessibilityState={rowState(p.checked, p.expanded)} onPress={p.onPress} style={style}>{body}</Press>;
}

function DenseRowLine(p: RowProps) {
  const { c } = useUi();
  let iconEl: ReactNode = null;
  if (p.icon) iconEl = p.vendor ? <VendorMark vendor={p.vendor} size={14} /> : <Icon name={p.icon} size={14} color={p.iconColor ?? c.foregroundMuted} />;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], flexShrink: 0 }}>
        {iconEl}
        {typeof p.title === "string"
          ? <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "500", color: c.foregroundMuted }}>{p.title}</Text>
          : p.title}
      </View>
      {p.meta ? <Text style={{ flex: 1, minWidth: 0, textAlign: "right", fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: p.metaColor ?? c.foreground }}>{p.meta}</Text> : <View style={{ flex: 1 }} />}
      {p.right}
      {p.onPress && p.expanded === undefined ? <Icon name="ChevronRight" size={14} color={c.foregroundMuted} /> : null}
    </View>
  );
}

function RowLine(p: RowProps) {
  const { compact } = useUi();
  const stacked = compact && !!p.right;
  return (
    <View style={{ flexDirection: stacked ? "column" : "row", alignItems: stacked ? "stretch" : "center", gap: space[2] }}>
      <View style={{ flex: stacked ? undefined : 1, flexDirection: "row", gap: space[3], minWidth: 0 }}>
        {p.icon ? <RowIcon icon={p.icon} vendor={p.vendor} color={p.iconColor} label={p.iconLabel} /> : null}
        <RowText {...p} />
      </View>
      {p.right ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2], flexShrink: 1, minWidth: 0, maxWidth: stacked ? undefined : "75%", paddingLeft: compact && p.icon ? space[7] - space[1] : 0 }}>{p.right}</View> : null}
    </View>
  );
}

function RowIcon({ icon, vendor, color, label }: { icon: string; vendor?: Vendor | null; color?: string; label?: string }) {
  const { c } = useUi();
  const glyph = vendor ? <VendorMark vendor={vendor} size={16} /> : <Icon name={icon} size={16} color={color ?? c.foregroundMuted} />;
  if (!label) return <View style={{ paddingTop: optical }}>{glyph}</View>;
  // `title` is react-native-web's native hover tooltip; RN's ViewProps omits it.
  const webTitle = Platform.OS === "web" ? ({ title: label } as Record<string, unknown>) : undefined;
  return <View accessible accessibilityLabel={label} {...webTitle} style={{ paddingTop: optical }}>{glyph}</View>;
}

function RowText({ title, strike, expanded, tag, tagColor, statusTag, meta, metaColor }: RowProps) {
  const { c } = useUi();
  return (
    <View style={{ flex: 1, gap: space[1], minWidth: 0 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2] }}>
        {typeof title === "string"
          ? <Text numberOfLines={expanded ? undefined : 2} style={{ flexShrink: 1, fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: strike ? c.foregroundMuted : c.foreground, textDecorationLine: strike ? "line-through" : "none" }}>{title}</Text>
          : title}
        {/* Tier 1, the status: the one tag with color and weight. Tier 2, the category: muted plain text. */}
        {statusTag}
        {tag ? <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.meta.fontSize, fontWeight: "400", color: tagColor ?? c.foregroundMuted }}>{tag}</Text> : null}
      </View>
      {meta ? <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: metaColor ?? c.foregroundMuted }}>{meta}</Text> : null}
    </View>
  );
}

export const Meta = ({ text }: { text: string }) => {
  const { c } = useUi();
  return <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{text}</Text>;
};
