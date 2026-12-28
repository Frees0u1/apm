// Stands in for "@getpaseo/plugin/client/ui" in the screenshot build: plain react-native-web pieces that keep the layout.
import * as lucide from "lucide-react";
import { icons } from "lucide-react";
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Pressable, ScrollView as RNScrollView, Text, TextInput as RNTextInput, View } from "react-native";

export const ScrollView = RNScrollView;
export const TextInput = RNTextInput;
export const FlatList = ({ data, renderItem }: { data: readonly unknown[]; renderItem: (i: { item: unknown; index: number }) => ReactNode }) => (
  <View>{data.map((item, index) => <View key={index}>{renderItem({ item, index })}</View>)}</View>
);
export const copyText = async () => {};
// The host draws a toast at the bottom of the window for a few seconds; the shim does the same so a result shows in a screenshot.
function toast(text: string, error = false) {
  const el = document.createElement("div");
  el.setAttribute("role", "status");
  el.textContent = text;
  el.style.cssText = `position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:20;max-width:90%;padding:10px 16px;border-radius:8px;font:14px sans-serif;color:#fff;background:${error ? "#b91c1c" : "#27272a"}`;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}
export const useToast = () => ({ show: (text: string) => toast(text), error: (text: string) => toast(text, true) });
export const Loading = () => <Text>Loading…</Text>;
// A stand-in: the source text in the host's foreground color, not the host's rendered Markdown.
// One Text per paragraph, so `--scroll-to` can reach a heading inside a long file.
// A GFM table paragraph is a grid of cells that keep their natural width, as the host draws a table, so a wide table is wider than its box.
export const Markdown = ({ children }: { children?: string }) => {
  const color = (window as unknown as { __shotColors?: { foreground: string } }).__shotColors?.foreground;
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map((s) => s.trim());
  return (
    <>{(children ?? "").split("\n\n").map((part, i) => {
      const lines = part.split("\n");
      if (lines.length > 2 && /^\s*\|?\s*:?-{3,}/.test(lines[1])) {
        return <View key={i} style={{ marginBottom: 12 }}>{[lines[0], ...lines.slice(2)].map((l, r) => (
          <View key={r} style={{ flexDirection: "row", gap: 12 }}>{cells(l).map((c, k) => <Text key={k} style={{ color, fontWeight: r === 0 ? "600" : "400", minWidth: 90, whiteSpace: "nowrap" } as object}>{c}</Text>)}</View>
        ))}</View>;
      }
      return <Text key={i} style={{ color, marginBottom: 12 }}>{part}</Text>;
    })}</>
  );
};
export const StreamedText = ({ children, ...p }: { children?: string }) => <Text {...p}>{children}</Text>;
export const ExternalLink = ({ children }: { children?: ReactNode }) => <Text>{children}</Text>;

// The host draws a Lucide icon by `name`, inline SVG by `icon.svg` (the brand marks) and a component by `icon`.
type IconIn = { name?: string; icon?: string | { svg: string } | ((p: { size: number; color: string }) => ReactNode); size?: number; color?: string };
export function Icon({ name, icon, size = 16, color = "#888" }: IconIn) {
  const spec = icon ?? name;
  if (typeof spec === "function") return <>{spec({ size, color })}</>;
  if (spec && typeof spec === "object" && "svg" in spec) {
    return <img alt="" width={size} height={size} src={`data:image/svg+xml;utf8,${encodeURIComponent(spec.svg)}`} style={{ display: "block" }} />;
  }
  // `icons` lists the canonical names only; a renamed icon (TriangleAlert) is an alias that only the named exports carry.
  const Lucide = typeof spec === "string" ? (icons as Record<string, ComponentType<{ size: number; color: string }>>)[spec] ?? (lucide as Record<string, unknown>)[spec] as ComponentType<{ size: number; color: string }> | undefined : undefined;
  return Lucide ? <Lucide size={size} color={color} /> : null;
}

// An open Modal is a centered panel over a dimmed page, as the host draws a sheet; a closed one draws nothing.
// It is a stand-in, not the Paseo host sheet: it uses the host theme colors (the harness sets window.__shotColors), has the
// dialog role, closes on Escape, and opens and closes with a short fade and rise. Under reduce motion (the media query the
// real useReduceMotion reads) only the fade stays. How the real host sheet moves is not shown here.
const SHEET_MS = 200, SHEET_OUT_MS = 130; // the exit takes about 65% of the entry, as the client's own exits do
// Keyframes, so the browser reports one animation per sheet. Under reduce motion the rise is left out and only the fade stays.
const SHEET_CSS = `
@keyframes shotIn { from { opacity: 0 } to { opacity: 1 } } @keyframes shotOut { from { opacity: 1 } to { opacity: 0 } }
@keyframes shotRiseIn { from { transform: translateY(12px) } to { transform: none } } @keyframes shotRiseOut { from { transform: none } to { transform: translateY(12px) } }`;
const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
function ModalImpl({ open, title, onOpenChange, children }: { open?: boolean; title?: string; onOpenChange?: (open: boolean) => void; children?: ReactNode }) {
  const [mounted, setMounted] = useState(!!open);
  const backdrop = useRef<HTMLElement | null>(null);
  if (open && !mounted) setMounted(true);
  // The sheet leaves when its exit animation ends (not on a timer, so a slowed animation still plays out); the timer is a fallback.
  useEffect(() => {
    if (open) return;
    const el = backdrop.current;
    const done = () => setMounted(false);
    el?.addEventListener("animationend", done, { once: true });
    const id = setTimeout(done, 3000);
    return () => { el?.removeEventListener("animationend", done); clearTimeout(id); };
  }, [open]);
  useEffect(() => {
    if (!open || !onOpenChange) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onOpenChange(false); };
    document.addEventListener("keydown", onKey, true); // capture: the focused TextInput stops bubbling
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, onOpenChange]);
  if (!mounted) return null;
  const colors = (window as unknown as { __shotColors?: { surface0: string; border: string; foreground: string } }).__shotColors;
  const dir = open ? "In" : "Out", ms = open ? SHEET_MS : SHEET_OUT_MS, still = reducedMotion();
  // Drawn on the page body, as the host draws a sheet: inside a View it would sit under the later siblings of the View's stacking context.
  return createPortal(
    <View ref={backdrop as never} style={{ position: "fixed" as "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: "rgba(0,0,0,0.45)", alignItems: "center", justifyContent: "center", zIndex: 10, animationName: `shot${dir}`, animationDuration: `${ms}ms`, animationFillMode: "both" } as object}>
      <style>{SHEET_CSS}</style>
      <View
        accessibilityRole={"dialog" as never}
        aria-label={title}
        aria-modal={true}
        style={{ width: "92%", maxWidth: 560, maxHeight: "86%", backgroundColor: colors?.surface0 ?? "#fff", borderWidth: 1, borderColor: colors?.border ?? "transparent", borderRadius: 12, overflow: "hidden", ...(still ? {} : { animationName: `shotRise${dir}`, animationDuration: `${ms}ms`, animationFillMode: "both" }) } as object}
      >
        <Text style={{ padding: 16, fontWeight: "600", color: colors?.foreground }}>{title}</Text>
        {children}
      </View>
    </View>,
    document.body,
  );
}
// Content scrolls by default; with scrollable={false} it is a bounded body that holds its own ScrollView and footer.
const ModalContent = ({ children, scrollable = true, contentContainerStyle }: { children?: ReactNode; scrollable?: boolean; contentContainerStyle?: object }) =>
  scrollable ? <RNScrollView contentContainerStyle={{ padding: 24, gap: 16, ...contentContainerStyle }}>{children}</RNScrollView>
    // As the host draws it: the default 24px padding and 16px gap (contentContainerStyle overrides them) and a bounded body of 85% of the window.
    : <View style={{ padding: 24, gap: 16, ...contentContainerStyle, height: "85vh" as unknown as number, flexShrink: 1, minHeight: 0 }}>{children}</View>;
export const Modal = Object.assign(ModalImpl, { Content: ModalContent });

const box = ({ children }: { children?: ReactNode; title?: string }) => <View style={{ padding: 8 }}>{children}</View>;
export const SettingsGroup = box, SettingsSection = box, SettingsCard = box, SettingsRow = box;
export const SettingsSwitch = box, SettingsInput = box, SettingsAction = box;
export const SettingsSelect = (p: { children?: ReactNode }) => <View>{p.children}</View>;
// The host's sidebar row: icon, label and a trailing slot.
export const SidebarRow = ({ onPress, icon, label = "APM", trailing }: { onPress?: () => void; icon?: IconIn["icon"]; label?: string; trailing?: ReactNode }) => (
  <Pressable onPress={onPress} style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 32, paddingHorizontal: 16 }}>
    <Icon icon={icon} size={16} /><Text style={{ flex: 1, fontSize: 14, color: "#71717a" }}>{label}</Text>{trailing}
  </Pressable>
);
export const SidebarSeparator = () => <View />;
export const WorkspaceRowBadge = () => <View />;
export const DocumentFrame = box;
export const Toggle = box, Action = box, Combobox = box;
export const Select = (p: { children?: ReactNode }) => <View>{p.children}</View>;
