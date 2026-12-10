// UI pieces shared by the boards (Screen.tsx) and New request (Requests.tsx), on the host's tokens.
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, type ToastApi } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View, type ViewStyle } from "react-native";
import { GH_SIGNED_OUT } from "../shared/contracts";
import { errorText } from "./format";
import { radius, space, TABULAR, type } from "./tokens";

export type C = PluginScreenProps["theme"]["colors"];
// multi: several repositories are on the boards, so cards name their repository.
// c is what to draw with: the host theme, or inside a board column its state tone (Screen.tsx ToneScope).
// base is always the host theme, for colors that must not take the column's tone.
export type Ui = { c: C; base: C; compact: boolean; touch: boolean; reduceMotion: boolean; multi: boolean };

export const UiContext = createContext<Ui | null>(null);
export function useUi(): Ui {
  const ui = useContext(UiContext);
  if (!ui) throw new Error("APM: useUi() called outside UiContext. Render host Modal content through <Sheet>.");
  return ui;
}
export const MONO = Platform.select({ ios: "Menlo", default: "monospace" });
export { TABULAR };
export const msg = (e: unknown) => errorText(e instanceof Error ? e.message : String(e));
export const signedOut = (e: unknown) => msg(e).includes(GH_SIGNED_OUT);
export const open = (url: string) => void openExternalUrl(url).catch(() => {});
// react-native-web passes `hovered` to Pressable style functions; RN's types only declare `pressed`.
export type PressState = { pressed: boolean; hovered?: boolean };

// One choice in a host Modal list (Move sheet, repository picker). The current choice is checked and inert.
export function PickRow({ label, current, onPress, detail, disabled }: { label: string; current: boolean; onPress(): void; detail?: ReactNode; disabled?: boolean }) {
  const { c, compact } = useUi();
  const inert = current || !!disabled;
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected: current, disabled: inert }} disabled={inert} onPress={onPress}
      style={(s) => ({
        minHeight: compact ? 48 : 44, paddingHorizontal: space[4], borderRadius: radius.control, flexDirection: "row", alignItems: "center", gap: space[2],
        backgroundColor: !inert && ((s as PressState).pressed || (s as PressState).hovered) ? c.surface2 : "transparent",
      })}>
      <Text numberOfLines={1} style={{ flex: 1, fontSize: type.title.fontSize, fontWeight: type.title.fontWeight, color: inert ? c.foregroundMuted : c.foreground }}>{label}</Text>
      {detail}
      {current ? <Icon name="Check" size={16} color={c.foregroundMuted} /> : null}
    </Pressable>
  );
}

// Host Modal content renders outside the plugin's React tree on native, so context does not reach it: re-provide it.
// Every host Modal in this plugin goes through Sheet. It draws on the host theme, never a board column's tone.
export function Sheet(p: { title: string; open: boolean; onOpenChange(open: boolean): void; contentContainerStyle?: ViewStyle; children: ReactNode }) {
  const inherited = useUi();
  const ui = useMemo(() => (inherited.c === inherited.base ? inherited : { ...inherited, c: inherited.base }), [inherited]);
  return (
    <Modal title={p.title} open={p.open} onOpenChange={p.onOpenChange}>
      <Modal.Content contentContainerStyle={p.contentContainerStyle}>
        <UiContext.Provider value={ui}>{p.children}</UiContext.Provider>
      </Modal.Content>
    </Modal>
  );
}

export function Btn(p: {
  kind: "quiet" | "secondary" | "accent" | "primary" | "warning"; label: ReactNode; a11y: string; onPress(): void;
  icon?: string; iconRight?: string; disabled?: boolean; full?: boolean; expanded?: boolean;
}) {
  const { c, touch } = useUi();
  const fg = p.kind === "accent" ? c.accentForeground : p.kind === "primary" ? c.surface0 : p.kind === "warning" ? c.statusWarning : p.kind === "quiet" ? c.foregroundMuted : c.foreground;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={p.a11y} aria-expanded={p.expanded} disabled={p.disabled} onPress={p.onPress}
      hitSlop={touch ? undefined : 2}
      style={(s) => ({
        minHeight: touch || p.full ? 44 : 32, paddingHorizontal: p.kind === "quiet" ? space[2] : space[3], borderRadius: radius.control, flexDirection: "row", alignItems: "center",
        justifyContent: "center", gap: 6, alignSelf: p.full ? "stretch" : undefined, opacity: p.disabled ? 0.5 : s.pressed ? 0.85 : 1,
        borderWidth: p.kind === "warning" ? 1 : 0, borderColor: p.kind === "warning" ? c.statusWarning : "transparent",
        backgroundColor: p.kind === "accent" ? c.accent : p.kind === "primary" ? c.foreground : p.kind === "secondary" || p.kind === "warning" || (s as PressState).hovered ? c.surface2 : "transparent",
      })}>
      {p.icon ? <Icon name={p.icon} size={14} color={fg} /> : null}
      <Text style={{ fontSize: type.body.fontSize, fontWeight: p.kind === "quiet" ? "500" : "600", color: fg }}>{p.label}</Text>
      {p.iconRight ? <Icon name={p.iconRight} size={14} color={fg} /> : null}
    </Pressable>
  );
}

export function IconButton(p: { icon: string; label: string; onPress(): void; busy?: boolean; pressed?: boolean }) {
  const { c, touch } = useUi();
  const size = touch ? 40 : 32;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={p.label} aria-pressed={p.pressed} aria-busy={p.busy}
      onPress={p.onPress} hitSlop={2}
      style={(s) => ({
        width: size, height: size, borderRadius: radius.control, alignItems: "center", justifyContent: "center", opacity: s.pressed ? 0.85 : 1,
        backgroundColor: p.pressed || (s as PressState).hovered ? c.surface2 : "transparent",
      })}>
      {p.busy ? <ActivityIndicator size="small" color={c.foregroundMuted} />
        : <Icon name={p.icon} size={16} color={p.pressed ? c.foreground : c.foregroundMuted} />}
    </Pressable>
  );
}

export function Banner({ text, onRetry, children }: { text: string; onRetry?(): void; children?: ReactNode }) {
  const { c } = useUi();
  return (
    <View accessibilityRole="alert" style={{ backgroundColor: c.surface1, borderWidth: 1, borderColor: c.statusDanger, borderRadius: radius.card, paddingVertical: 10, paddingHorizontal: space[3], gap: space[2] }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Icon name="AlertCircle" size={16} color={c.statusDanger} />
        <Text style={{ flex: 1, fontSize: type.body.fontSize, color: c.foreground }}>{text}</Text>
        {onRetry ? <Btn kind="secondary" label="Retry" a11y="Retry" onPress={onRetry} /> : null}
      </View>
      {children}
    </View>
  );
}

// The toast comes from the caller: this banner also renders inside Sheet, where host hooks are not safe on native.
export function GhBanner({ toast }: { toast: ToastApi }) {
  const { c } = useUi();
  const cmd = "gh auth login";
  return (
    <Banner text={GH_SIGNED_OUT}>
      <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: c.surface2, borderRadius: radius.control, paddingLeft: space[2] }}>
        <Text selectable style={{ flex: 1, fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{cmd}</Text>
        <IconButton icon="Copy" label="Copy command" onPress={() => void copyText(cmd).then(() => toast.show("Copied"), () => toast.error("Couldn't copy"))} />
      </View>
    </Banner>
  );
}

export function InlineError({ text, onRetry }: { text: string; onRetry?(): void }) {
  const { c } = useUi();
  return (
    <View accessibilityRole="alert" style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
      <Icon name="AlertCircle" size={14} color={c.statusDanger} />
      <Text style={{ flexShrink: 1, fontSize: type.meta.fontSize, color: c.statusDanger }}>{text}</Text>
      {onRetry ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Retry" onPress={onRetry} hitSlop={10}>
          <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.statusDanger, textDecorationLine: "underline" }}>Retry</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
