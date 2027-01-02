// UI pieces shared by the boards (Screen.tsx) and New request (Requests.tsx), on the host's tokens.
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, ScrollView, TextInput, useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import { createContext, createElement, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ActivityIndicator, Animated, Modal as RNModal, Platform, Pressable, Text, useWindowDimensions, View, type PressableProps, type ReturnKeyTypeOptions, type ViewStyle } from "react-native";
import { GH_SIGNED_OUT } from "../shared/contracts";
import { ignore } from "../shared/ignore.mjs";
import { bannerRoles, MONO_LABEL_WIDTH, splitDottedKey } from "./apm-config-actions";
import { bannerLead, errorText } from "./format";
import { useT } from "./i18n";
import { linkKeyHandler, type KeyEv } from "./link-key";
import { infoTipRows, issueLinkLabel, issueUrl, TIP_MARGIN, tipPanelWidth, tipStore, type InfoTipData } from "./info-tip";
import { reduced, springTo, useAnimatedValue, useCountPop, useEnter, usePressScale } from "./motion";
import { clampPercent, PERCENT_ACTION_STEP, PERCENT_MAX, PERCENT_MIN, percentAt, percentStep, SLIDER_THUMB, thumbCenter } from "./thresholds";
import { hoverStep, linkColor } from "./tint";
import { TABULAR, lift, menuPlacement, optical, radius, space, tabStep, type } from "./tokens";

export type C = PluginScreenProps["theme"]["colors"];
// multi: several repositories are on the boards, so cards name their repository.
// c is what to draw with: the host theme, or inside a board column its state tone (Board.tsx ToneScope).
// base is always the host theme, for colors that must not take the column's tone.
export type Ui = { c: C; base: C; compact: boolean; touch: boolean; reduceMotion: boolean; multi: boolean };

export const UiContext = createContext<Ui | null>(null);
export function useUi(): Ui {
  const ui = useContext(UiContext);
  if (!ui) throw new Error("APM: useUi() called outside UiContext. Render host Modal content through <Sheet>.");
  return ui;
}
// The input font on compact is 16 px, off the type scale on purpose: a smaller one makes iOS Safari zoom the page on focus.
export const INPUT_FONT_COMPACT = 16;
// A 1 px hairline: the border width that other insets add to or take from (a switch track, a card edge, a cell bleed).
export const HAIRLINE = 1;
export const MONO = Platform.select({ ios: "Menlo", default: "monospace" });
export { TABULAR };
export const msg = (e: unknown) => errorText(e instanceof Error ? e.message : String(e));
export const signedOut = (e: unknown) => msg(e).includes(GH_SIGNED_OUT);
export const open = (url: string) => void openExternalUrl(url).catch((e) => ignore("the host could not open the link; there is nothing to recover", e));

export const touchBox = { minWidth: 44, minHeight: 44 } as const;

// Enter on a web link-role control without an href (see link-key.ts). Spread it on a raw Pressable; Press does it itself.
// The handler and its rules (chaining, default-prevented, child keys) are `linkKeyHandler` in link-key.ts; native keeps only the caller's own.
export function linkKeyDown(role: string | undefined, disabled: boolean, hasHref: boolean, onPress: (() => void) | null | undefined, next?: (e: KeyEv) => void) {
  if (Platform.OS !== "web") return next ? { onKeyDown: next } : {};
  return { onKeyDown: linkKeyHandler(role, disabled, hasHref, onPress, next) };
}

// A truncated list's "+n more" link to the full list on GitHub.
// `label` replaces the "+n more" text, for a clipped text that links to its full version.
export function MoreLink({ n, url, label }: { n?: number; url: string; label?: string }) {
  const { c, touch } = useUi();
  const t = useT();
  return (
    <Pressable accessibilityRole="link" onPress={() => open(url)} {...linkKeyDown("link", false, false, () => open(url))} style={{ alignSelf: "flex-start", ...(touch ? touchBox : null), justifyContent: "center" }}>
      <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted, textDecorationLine: "underline" }}>{label ?? t("kit.more", { n: n ?? 0 })}</Text>
    </Pressable>
  );
}
// react-native-web passes `hovered` to Pressable style functions; RN's types only declare `pressed`.
export type PressState = { pressed: boolean; hovered?: boolean; focused?: boolean };

// Keyboard focus shows a ring; a mouse click that focuses does not. One module flag: a key press sets it, a pointer press clears it.
let keyboardFocus = false;
// The client is typed without the DOM lib, so the web document is reached through globalThis.
const webDoc = (globalThis as {
  document?: {
    addEventListener(type: string, fn: (e: { key?: string }) => void, capture?: boolean): void;
    removeEventListener(type: string, fn: (e: { key?: string }) => void, capture?: boolean): void;
  };
}).document;
if (Platform.OS === "web" && webDoc) {
  webDoc.addEventListener("keydown", () => { keyboardFocus = true; }, true);
  webDoc.addEventListener("pointerdown", () => { keyboardFocus = false; }, true);
}

// What a control's look can depend on. `focused` is true only after keyboard focus, on web.
export type PressLook = { pressed: boolean; hovered: boolean; focused: boolean; disabled: boolean };

// Style keys that place the control among its neighbours: they stay on the outer Pressable, everything else is the look.
const PLACEMENT = /^(width|height|minWidth|minHeight|maxWidth|maxHeight|flex|flexGrow|flexShrink|flexBasis|alignSelf|margin\w*|position|top|right|bottom|left|zIndex|aspectRatio)$/;
const outerOf = (st: ViewStyle) => Object.fromEntries(Object.entries(st).filter(([k]) => PLACEMENT.test(k))) as ViewStyle;
const lookOf = (st: ViewStyle) => Object.fromEntries(Object.entries(st).filter(([k]) => !PLACEMENT.test(k))) as ViewStyle;
const IDLE: PressLook = { pressed: false, hovered: false, focused: false, disabled: false };

// The one pressable of the plugin. The Pressable outside holds the handlers, accessibility props and placement;
// the Animated.View inside holds the look and the press scale (snap, none under reduce motion).
// Hover (web) gives a transparent control one surface step; keyboard focus (web) a 2px accent ring; disabled is 0.5 with no scale or hover.
// The outer Pressable gets no browser outline: the inner ring is the one focus indicator. `title` is react-native-web's hover tooltip. `style` is one ViewStyle (or a function of the state); `dim={false}` keeps an inert control at full opacity; `hover={false}` drops the hover step.
export function Press({ style, disabled, dim = true, hover = true, children, onPressIn, onPressOut, onFocus, onBlur, ...rest }: Omit<PressableProps, "style" | "children"> & {
  style?: ViewStyle | ((s: PressLook) => ViewStyle); title?: string; dim?: boolean; hover?: boolean; children?: ReactNode | ((s: PressLook) => ReactNode);
  // React 19 passes a ref as a prop; `...rest` gives it to the Pressable (focus moves, docs/design.md 14.7).
  ref?: (el: unknown) => void;
}) {
  const { c, reduceMotion } = useUi();
  const scale = usePressScale(reduceMotion);
  const [focus, setFocus] = useState(false);
  const styleOf = (s: PressLook) => (typeof style === "function" ? style(s) : style ?? {});
  return (
    <Pressable {...rest} {...linkKeyDown(rest.accessibilityRole, !!disabled, !!(rest as { href?: string }).href, rest.onPress as (() => void) | undefined, (rest as { onKeyDown?(e: KeyEv): void }).onKeyDown)} disabled={disabled} accessibilityState={{ ...rest.accessibilityState, disabled: !!disabled }}
      onPressIn={(e) => { scale.handlers.onPressIn(); onPressIn?.(e); }}
      onPressOut={(e) => { scale.handlers.onPressOut(); onPressOut?.(e); }}
      onFocus={(e) => { setFocus(keyboardFocus); onFocus?.(e); }}
      onBlur={(e) => { setFocus(false); onBlur?.(e); }}
      style={{ ...outerOf(styleOf(IDLE)), outlineWidth: 0 }}>
      {(s) => {
        const st: PressLook = { pressed: s.pressed, hovered: !!(s as PressState).hovered && !disabled, focused: focus && !disabled, disabled: !!disabled };
        const look = lookOf(styleOf(st));
        const fill = look.backgroundColor;
        const bare = fill === undefined || fill === "transparent";
        // A filled control with a fixed look steps from its fill on hover; one with a state function decides its hover itself.
        const stepped = hover && !disabled && st.hovered && !bare && typeof style !== "function" && typeof fill === "string"
          ? hoverStep(fill, fill === c.foreground ? c.surface0 : c.foreground) : null;
        return (
          <Animated.View style={[
            { flexGrow: 1, alignSelf: "stretch" }, look,
            hover && bare && !disabled && (st.hovered || st.pressed) ? { backgroundColor: c.surface2 } : null,
            stepped ? { backgroundColor: stepped } : null,
            st.focused ? { boxShadow: `0 0 0 2px ${c.accent}` } : null,
            disabled && dim ? { opacity: 0.5 } : null,
            scale.style,
          ]}>
            {typeof children === "function" ? children(st) : children}
          </Animated.View>
        );
      }}
    </Pressable>
  );
}

// One choice in a host Modal list (Move sheet, repository picker). The current choice is checked and inert.
// `leading` sits before the label; `sub` is a second, muted line under it; `a11y` replaces the label as the accessible name.
export function PickRow({ label, current, onPress, detail, disabled, leading, sub, a11y }: {
  label: string; current: boolean; onPress(): void; detail?: ReactNode; disabled?: boolean; leading?: ReactNode; sub?: ReactNode; a11y?: string;
}) {
  const { c, compact } = useUi();
  const inert = current || !!disabled;
  const text = <Text numberOfLines={1} style={{ fontSize: type.title.fontSize, fontWeight: type.title.fontWeight, color: inert ? c.foregroundMuted : c.foreground }}>{label}</Text>;
  return (
    <Press accessibilityRole="button" accessibilityLabel={a11y} accessibilityState={{ selected: current }} disabled={inert} dim={false} onPress={onPress}
      style={{ minHeight: compact ? 48 : 44, paddingVertical: sub ? space[2] : 0, paddingHorizontal: space[4], borderRadius: radius.control, flexDirection: "row", alignItems: "center", gap: space[2] }}>
      {leading}
      {sub ? (
        <View style={{ flex: 1, minWidth: 0 }}>
          {text}
          <Text numberOfLines={2} style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{sub}</Text>
        </View>
      ) : <View style={{ flex: 1, minWidth: 0 }}>{text}</View>}
      {detail}
      {current ? <Icon name="Check" size={16} color={c.foregroundMuted} /> : null}
    </Press>
  );
}

// Host Modal content renders outside the plugin's React tree on native, so context does not reach it: re-provide it.
// Every host Modal in this plugin goes through Sheet. It draws on the host theme, never a board column's tone.
// With `footer` the body scrolls in its own ScrollView and the footer sits below it, outside the scroll area, under a divider.
export function Sheet(p: { title: string; open: boolean; onOpenChange(open: boolean): void; contentContainerStyle?: ViewStyle; footer?: ReactNode; children: ReactNode }) {
  const inherited = useUi();
  const ui = useMemo(() => (inherited.c === inherited.base ? inherited : { ...inherited, c: inherited.base }), [inherited]);
  return (
    <Modal title={p.title} open={p.open} onOpenChange={p.onOpenChange}>
      {p.footer ? (
        // The host pads its content by default (24px, gap 16); the footer divider must run edge to edge, so the body pads itself.
        <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
          <UiContext.Provider value={ui}>
            <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ padding: space[4], ...p.contentContainerStyle }}>{p.children}</ScrollView>
            <View style={{ borderTopWidth: 1, borderTopColor: ui.c.border, backgroundColor: ui.c.surface0, paddingHorizontal: space[4], paddingVertical: space[3], gap: space[2] }}>{p.footer}</View>
          </UiContext.Provider>
        </Modal.Content>
      ) : (
        <Modal.Content contentContainerStyle={p.contentContainerStyle}>
          <UiContext.Provider value={ui}>{p.children}</UiContext.Provider>
        </Modal.Content>
      )}
    </Modal>
  );
}

// The check that closes a successful action: it pops in (`pop`) once, and only fades under reduce motion.
function DonePop({ color }: { color: string }) {
  const { reduceMotion } = useUi();
  const enter = useEnter(true, { feel: "pop", appear: true, distance: 6, reduceMotion });
  return <Animated.View style={enter.style}><Icon name="Check" size={14} color={color} /></Animated.View>;
}

// `state` swaps the icon in place: "busy" a spinner, "done" the check. The button keeps its size and label slot.
export function Btn(p: {
  kind: "quiet" | "secondary" | "accent" | "primary" | "warning" | "danger"; label: ReactNode; a11y: string; onPress(): void;
  icon?: string; iconRight?: string; disabled?: boolean; full?: boolean; expanded?: boolean; selected?: boolean; state?: "busy" | "done";
  /** The button gives way in a row that cannot wrap: its label cuts to one line with an ellipsis. */
  shrink?: boolean;
  /** The hover tooltip on web. */
  title?: string;
  /** A quiet button in the danger text color, for a destructive choice that asks for a second press. */
  tone?: "danger";
}) {
  const { c, touch, reduceMotion } = useUi();
  const fg = p.kind === "accent" ? c.accentForeground : p.kind === "primary" ? c.surface0 : p.kind === "warning" ? c.statusWarning : p.kind === "danger" || (p.kind === "quiet" && p.tone === "danger") ? c.statusDanger : p.kind === "quiet" ? c.foregroundMuted : c.foreground;
  return (
    <Press accessibilityRole="button" accessibilityLabel={p.a11y} title={p.title} aria-expanded={p.expanded} accessibilityState={p.selected === undefined ? undefined : { selected: p.selected }} aria-busy={p.state === "busy"} accessibilityLiveRegion={p.state ? "polite" : undefined} disabled={p.disabled} onPress={p.onPress}
      hitSlop={touch ? undefined : 2}
      style={{
        minHeight: touch || p.full ? 44 : 32, ...(p.label === null ? { minWidth: 32 } : null), ...(touch && !p.shrink ? { minWidth: 44 } : null),
        paddingHorizontal: p.kind === "quiet" ? space[2] : space[3], borderRadius: radius.control, flexDirection: "row", alignItems: "center",
        justifyContent: "center", gap: space[1] + optical, alignSelf: p.full ? "stretch" : undefined, ...(p.shrink ? { flexShrink: 1, minWidth: 0 } : null),
        borderWidth: p.kind === "warning" || p.kind === "danger" ? 1 : 0, borderColor: p.kind === "warning" ? c.statusWarning : p.kind === "danger" ? c.statusDanger : "transparent",
        backgroundColor: p.kind === "accent" ? c.accent : p.kind === "primary" ? c.foreground : p.kind === "secondary" || p.kind === "warning" || p.kind === "danger" ? c.surface2 : "transparent",
      }}>
      {p.state === "done" ? <DonePop color={fg} />
        : p.state === "busy" ? (reduceMotion ? <Icon name="LoaderCircle" size={14} color={fg} /> : <ActivityIndicator size="small" color={fg} />)
        : p.icon ? <Icon name={p.icon} size={14} color={fg} /> : null}
      {/* A null label is an icon-only button: no empty text and no gap beside the icon. */}
      {p.label === null ? null : <Text numberOfLines={p.shrink ? 1 : undefined} style={{ fontSize: type.body.fontSize, fontWeight: p.kind === "quiet" ? "500" : "600", color: fg, ...(p.shrink ? { flexShrink: 1 } : null) }}>{p.label}</Text>}
      {p.iconRight ? <Icon name={p.iconRight} size={14} color={fg} /> : null}
    </Press>
  );
}

// The last non-null value of `v`. A sheet that closes by setting its subject to null keeps its title and rows while it fades out.
export function useLastValue<T>(v: T | null): T | null {
  const [last, setLast] = useState(v);
  if (v && v !== last) setLast(v);
  return v ?? last;
}

// A spinner, or under reduce motion the static icon Btn uses in its place.
export function Spinner({ size = "small", color }: { size?: "small" | "large"; color: string }) {
  const { reduceMotion } = useUi();
  return reduceMotion ? <Icon name="LoaderCircle" size={size === "small" ? 14 : 20} color={color} /> : <ActivityIndicator size={size} color={color} />;
}

// `badge`: a count drawn at the corner (hidden at 0); put it in `label` too, so it is not only drawn.
// On touch the hit area reaches 44 by 44 px (the 40 px button and 2 px of slop on each side).
export function IconButton(p: { icon: string; label: string; onPress(): void; busy?: boolean; pressed?: boolean; expanded?: boolean; disabled?: boolean; badge?: number }) {
  const { c, touch } = useUi();
  const size = touch ? 40 : 32;
  const active = Boolean(p.pressed || p.expanded);
  return (
    <Press accessibilityRole="button" accessibilityLabel={p.label} aria-pressed={p.pressed} aria-expanded={p.expanded} accessibilityState={p.expanded === undefined ? undefined : { expanded: p.expanded }} aria-busy={p.busy}
      onPress={p.onPress} disabled={p.disabled} hitSlop={2}
      style={{ width: size, height: size, borderRadius: radius.control, alignItems: "center", justifyContent: "center", backgroundColor: active ? c.surface2 : "transparent" }}>
      {p.busy ? <Spinner color={c.foregroundMuted} />
        : <Icon name={p.icon} size={16} color={active ? c.foreground : c.foregroundMuted} />}
      {p.badge ? <View pointerEvents="none" style={{ position: "absolute", top: -2, right: -4 }}><CountBadge count={p.badge} /></View> : null}
    </Press>
  );
}

// `detail` is the cause (a status, the server's words), muted after the short message.
// tone "warning": a notice that stops nothing (a renamed config key), in the warning colour.
export function Banner({ text, detail, onRetry, retryLabel, tone = "danger", children }: { text: string; detail?: string; onRetry?(): void; retryLabel?: string; tone?: "danger" | "warning"; children?: ReactNode }) {
  const { c, reduceMotion } = useUi();
  const t = useT();
  const retry = retryLabel ?? t("common.retry");
  const enter = useEnter(true, { appear: true, reduceMotion });
  const accent = tone === "warning" ? c.statusWarning : c.statusDanger;
  // A warning banner with children (a copy row) leaves the container role unset: a text role on the
  // container would hide the controls inside it from assistive tech. The message text keeps the role.
  // The role table lives in `bannerRoles` (client/apm-config-actions.ts), which unit tests pin.
  const roles = bannerRoles(tone, Boolean(children));
  const containerRole = roles.container;
  const messageRole = roles.messageText;
  return (
    <Animated.View accessibilityRole={containerRole} style={[enter.style, { backgroundColor: c.surface1, borderWidth: 1, borderColor: accent, borderRadius: radius.card, paddingVertical: space[2] + optical, paddingHorizontal: space[3], gap: space[2] }]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Icon name="AlertCircle" size={16} color={accent} />
        <Text accessibilityRole={messageRole} style={{ flex: 1, fontSize: type.body.fontSize, color: c.foreground }}>
          {bannerLead(text, detail)}{detail ? <Text style={{ color: c.foregroundMuted }}>{` · ${detail}`}</Text> : null}
        </Text>
        {onRetry ? <Btn kind="secondary" label={retry} a11y={retry} onPress={onRetry} /> : null}
      </View>
      {children}
    </Animated.View>
  );
}

// The toast comes from the caller: this banner also renders inside Sheet, where host hooks are not safe on native.
export function GhBanner({ toast, onRetry }: { toast: ToastApi; onRetry?(): void }) {
  const t = useT();
  const cmd = "gh auth login";
  // GH_SIGNED_OUT is what signedOut() looks for in an error; the banner shows the catalog text.
  return (
    <Banner text={t("kit.ghSignedOut")} onRetry={onRetry} retryLabel={t("kit.checkAgain")}>
      <CommandRow command={cmd} toast={toast} />
    </Banner>
  );
}

// A monospace command row with a copy button, as the gh banner shows it. The caller holds the toast.
export function CommandRow({ command, toast }: { command: string; toast: ToastApi }) {
  const { c } = useUi();
  const t = useT();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: c.surface2, borderRadius: radius.control, paddingLeft: space[2] }}>
      <Text selectable style={{ flex: 1, fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{command}</Text>
      <IconButton icon="Copy" label={t("kit.copyCommand")} onPress={() => void copyText(command).then(() => toast.show(t("common.copied")), () => toast.error(t("common.copyFailed")))} />
    </View>
  );
}

export function LoadError({ what, error, onRetry }: { what: string; error: unknown; onRetry(): void }) {
  const toast = useToast();
  const t = useT();
  return signedOut(error) ? <GhBanner toast={toast} onRetry={onRetry} /> : <Banner text={t("kit.loadFailed", { what })} detail={msg(error)} onRetry={onRetry} />;
}

export function InlineError({ text, onRetry, retryLabel }: { text: string; onRetry?(): void; retryLabel?: string }) {
  const { c, reduceMotion } = useUi();
  const t = useT();
  const enter = useEnter(true, { appear: true, reduceMotion });
  return (
    <Animated.View accessibilityRole="alert" style={[enter.style, { flexDirection: "row", alignItems: "flex-start", gap: space[1] + optical }]}>
      <Icon name="AlertCircle" size={14} color={c.statusDanger} />
      <Text style={{ flexShrink: 1, fontSize: type.meta.fontSize, color: c.statusDanger }}>{text}</Text>
      {onRetry ? (
        <Press accessibilityRole="button" accessibilityLabel={retryLabel ?? t("common.retry")} onPress={onRetry} hitSlop={10} hover={false}>
          <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.statusDanger, textDecorationLine: "underline" }}>{t("common.retry")}</Text>
        </Press>
      ) : null}
    </Animated.View>
  );
}

// A small label with a count, a state dot or a check: tags, filters, status. `selected` fills it.
// `icon` (an icon name) and `tone` (a status color) make a result chip: the icon and the word carry the meaning, the color only backs it.
export function Chip(p: { label: string; dot?: string; check?: boolean; count?: number; selected?: boolean; icon?: string; tone?: string; oneLine?: boolean }) {
  const { c } = useUi();
  const fg = p.selected ? c.surface0 : p.tone ?? c.foreground;
  // `oneLine`: free text (a reason, an error) shrinks to the width of its row and ends in an ellipsis.
  return (
    <View style={{ height: 20, ...(p.oneLine ? { maxWidth: "100%", flexShrink: 1 } : null), flexDirection: "row", alignItems: "center", gap: space[1], paddingHorizontal: space[2], borderRadius: radius.pill, borderWidth: 1, borderColor: p.selected ? "transparent" : c.border, backgroundColor: p.selected ? c.foreground : c.surface2 }}>
      {p.dot ? <View style={{ width: 6, height: 6, borderRadius: radius.control, backgroundColor: p.dot }} /> : null}
      {p.check ? <Icon name="Check" size={11} color={fg} /> : null}
      {p.icon ? <Icon name={p.icon} size={11} color={fg} /> : null}
      <Text numberOfLines={p.oneLine ? 1 : undefined} style={{ ...(p.oneLine ? { flexShrink: 1 } : null), fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: fg }}>{p.label}</Text>
      {p.count !== undefined ? <Text style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: p.selected ? fg : c.foregroundMuted, fontVariant: TABULAR }}>{p.count}</Text> : null}
    </View>
  );
}
export const Pill = Chip;

// One choice of a few, side by side. The indicator slides to the chosen segment on `snap`. Segments are equal width.
export function Segmented<T extends string>(p: { options: { value: T; label: string }[]; value: T; onChange(value: T): void; a11y: string; disabled?: boolean }) {
  const { c, touch, reduceMotion } = useUi();
  const [width, setWidth] = useState(0);
  const index = Math.max(0, p.options.findIndex((o) => o.value === p.value));
  const x = useAnimatedValue(0);
  const seg = Math.max(0, width - 4) / Math.max(1, p.options.length);
  const placed = useRef(false);
  useEffect(() => {
    if (width === 0) return;
    if (!placed.current || reduced("translate", reduceMotion)) x.setValue(index * seg);
    else springTo(x, index * seg, "snap");
    placed.current = true;
  }, [index, seg, width, reduceMotion, x]);
  return (
    <View accessibilityRole="tablist" accessibilityLabel={p.a11y} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      style={{ flexDirection: "row", padding: optical, borderRadius: radius.control, backgroundColor: c.surface2 }}>
      <Animated.View pointerEvents="none" style={{ position: "absolute", top: 2, bottom: 2, left: 2, width: seg, borderRadius: radius.control - optical, backgroundColor: c.surface0, transform: [{ translateX: x }] }} />
      {p.options.map((o) => (
        <Press key={o.value} accessibilityRole="tab" accessibilityLabel={o.label} accessibilityState={{ selected: o.value === p.value }} disabled={p.disabled} hover={false} hitSlop={touch ? { top: 8, bottom: 8 } : undefined}
          onPress={() => p.onChange(o.value)} style={{ flex: 1, minHeight: 28, alignItems: "center", justifyContent: "center", borderRadius: radius.control - optical }}>
          <Text numberOfLines={1} style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "500", color: o.value === p.value ? c.foreground : c.foregroundMuted }}>{o.label}</Text>
        </Press>
      ))}
    </View>
  );
}

// A number in a filled caption badge (foreground fill, surface0 text). It pops when the number changes while it is shown;
// render it only for a count above 0.
export function CountBadge({ count }: { count: number }) {
  const { c, reduceMotion } = useUi();
  const pop = useCountPop(count, reduceMotion);
  return (
    <Animated.View style={[{ minWidth: 18, height: 18, paddingHorizontal: space[1], borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: c.foreground }, pop]}>
      <Text style={{ fontSize: type.caption.fontSize, fontWeight: "600", color: c.surface0, fontVariant: TABULAR }}>{count}</Text>
    </Animated.View>
  );
}

// The views of the board as underline tabs. Tabs take their text's width; a 2px ink under the chosen one slides to it on
// `snap` with transforms only (a 1px bar scaled to the tab's width). `value` null (no tab chosen) hides the ink. The first
// placement and reduce motion land at once. Each tab is a `tab` with its selected state; keyboard focus shows the Press ring.
export function Tabs<T extends string>(p: { options: { value: T; label: string; count?: number }[]; value: T | null; onChange(value: T): void; a11y: string }) {
  const { c, compact, reduceMotion } = useUi();
  // Tab widths as laid out. A tab's x is the sum of the widths before it: on web a scrolled row reports a shifted layout x.
  const [widths, setWidths] = useState<Record<string, number>>({});
  const at = p.value === null ? -1 : p.options.findIndex((o) => o.value === p.value);
  const span = at < 0 || p.options.slice(0, at + 1).some((o) => widths[o.value] === undefined)
    ? undefined
    : { x: p.options.slice(0, at).reduce((sum, o) => sum + widths[o.value], 0), w: widths[p.options[at].value] };
  const x = useAnimatedValue(0);
  const w = useAnimatedValue(0);
  const shown = useAnimatedValue(0);
  const placed = useRef(false);
  useEffect(() => {
    if (!span) {
      shown.setValue(0);
      placed.current = false;
      return;
    }
    shown.setValue(1);
    if (!placed.current || reduced("translate", reduceMotion)) {
      x.setValue(span.x);
      w.setValue(span.w);
    } else {
      springTo(x, span.x, "snap");
      springTo(w, span.w, "snap");
    }
    placed.current = true;
  }, [span?.x, span?.w, reduceMotion, x, w, shown]); // eslint-disable-line react-hooks/exhaustive-deps -- span is read through its two numbers
  // Web: one Tab stop (the chosen tab, or the first when none is chosen), and the arrow keys, Home and End move between tabs.
  const els = useRef<Record<string, { focus(): void } | null>>({});
  const focused = useRef<string | null>(null);
  const web = Platform.OS === "web";
  const stop = Math.max(0, p.options.findIndex((o) => o.value === p.value));
  const onKeyDown = (e: { key: string; preventDefault(): void }) => {
    const at = p.options.findIndex((o) => o.value === focused.current);
    const to = tabStep(p.options.length, at < 0 ? stop : at, e.key);
    if (to === null) return;
    e.preventDefault();
    const next = p.options[to];
    focused.current = next.value;
    els.current[next.value]?.focus();
    p.onChange(next.value);
  };
  const webProps = web ? ({ onKeyDown } as object) : {};
  // On compact the row scrolls sideways when the tabs are wider than the screen; the chosen tab is centered in view.
  const scroller = useRef<{ scrollTo(o: { x: number; animated: boolean }): void } | null>(null);
  const [viewW, setViewW] = useState(0);
  const centered = useRef("");
  const sx = span?.x;
  const sw = span?.w;
  // Only a new choice or a new view width scrolls: a tab that grows (a count appears) must not pull the row back from where the user swiped.
  useEffect(() => {
    if (!compact) { centered.current = ""; return; }
    const key = `${p.value}|${viewW}`;
    if (sx === undefined || sw === undefined || viewW === 0 || centered.current === key) return;
    centered.current = key;
    scroller.current?.scrollTo({ x: Math.max(0, sx + sw / 2 - viewW / 2), animated: !reduced("translate", reduceMotion) });
  }, [p.value, sx, sw, viewW, compact, reduceMotion]);
  const row = (
    <View accessibilityRole="tablist" accessibilityLabel={p.a11y} {...webProps} style={{ flexDirection: "row", alignItems: "stretch" }}>
      {p.options.map((o, i) => {
        const on = o.value === p.value;
        const webTab = web ? ({ tabIndex: i === stop ? 0 : -1, ref: (el: { focus(): void } | null) => { els.current[o.value] = el; }, onFocus: () => { focused.current = o.value; } } as object) : {};
        return (
          <Press key={o.value} {...webTab} accessibilityRole="tab" accessibilityLabel={o.count ? `${o.label}, ${o.count}` : o.label} aria-selected={on} accessibilityState={{ selected: on }}
            onPress={() => p.onChange(o.value)} hitSlop={{ top: 4, bottom: 4 }}
            onLayout={(e) => {
              const { width } = e.nativeEvent.layout;
              setWidths((cur) => (cur[o.value] === width ? cur : { ...cur, [o.value]: width }));
            }}
            style={{ height: compact ? 40 : 36, paddingHorizontal: compact ? space[2] : space[3], borderRadius: radius.control, flexDirection: "row", alignItems: "center", gap: space[1] + optical }}>
            <Text style={{ fontSize: type.title.fontSize, fontWeight: type.title.fontWeight, color: on ? c.foreground : c.foregroundMuted }}>{o.label}</Text>
            {o.count ? <CountBadge count={o.count} /> : null}
          </Press>
        );
      })}
      <Animated.View pointerEvents="none"
        style={{ position: "absolute", left: 0, bottom: 0, width: 1, height: 2, backgroundColor: c.foreground, opacity: shown, transformOrigin: "0% 50%", transform: [{ translateX: x }, { scaleX: w }] }} />
    </View>
  );
  if (!compact) return row;
  return (
    // The 2 px padding leaves room for the focus ring (the scroll view clips it); the -2 px margin keeps the toolbar's size.
    <ScrollView ref={scroller as never} horizontal showsHorizontalScrollIndicator={false} style={{ margin: -optical }} contentContainerStyle={{ padding: optical }} onLayout={(e) => setViewW(e.nativeEvent.layout.width)}>
      {row}
    </ScrollView>
  );
}

// board: a card of the Tasks and Reviews boards. More room (12 x 14, gap 10), and on web the lift shadow with a 1 px rise while hovered.
// The wrapper is not a control (no role, not focusable): the title link and the buttons inside are.
export function Card({ children, outlined, board }: { children: ReactNode; outlined?: boolean; board?: boolean }) {
  const { c } = useUi();
  const border = outlined ? 2 : 1;
  const box: ViewStyle = board
    ? { backgroundColor: c.surface1, borderRadius: radius.card, borderWidth: border, borderColor: outlined ? c.accent : c.border, paddingVertical: space[3] + HAIRLINE - border, paddingHorizontal: space[3] + optical + HAIRLINE - border, gap: space[2] + optical }
    : { backgroundColor: c.surface1, borderRadius: radius.card, borderWidth: border, borderColor: outlined ? c.accent : c.border, padding: outlined ? space[3] - HAIRLINE : space[3], gap: space[2] };
  if (!board) return <View style={box}>{children}</View>;
  // Native has no hover: a plain View. On web the Pressable only reports hover; "inherit" keeps the drag cursor of the Draggable around it.
  if (Platform.OS !== "web") return <View style={box}>{children}</View>;
  return (
    <Pressable accessible={false} focusable={false} style={(s) => [box, { cursor: "inherit" } as unknown as ViewStyle, (s as PressState).hovered ? { ...lift(c.surface0), transform: [{ translateY: -1 }] } : null]}>
      {children}
    </Pressable>
  );
}

// A block where content is on its way: card surface and border (a surface2 block would vanish on a light canvas), static, no shimmer.
// `h` is its height (76 is a card, 56 a short one), `r` its corner radius.
export function Skeleton({ h = 76, r = radius.card }: { h?: number; r?: number }) {
  const { c } = useUi();
  return <View aria-busy style={{ height: h, borderRadius: r, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border }} />;
}

// The one empty form: a title, an optional line, an optional icon and action (children).
export function Empty({ title, text, icon, iconColor, children }: { title: string; text?: string; icon?: string; iconColor?: string; children?: ReactNode }) {
  const { c } = useUi();
  return (
    <View style={{ paddingVertical: space[6] + space[2], alignItems: "center", gap: space[2] }}>
      {icon ? <Icon name={icon} size={20} color={iconColor ?? c.foregroundMuted} /> : null}
      <Text accessibilityRole="header" style={{ fontSize: type.section.fontSize, fontWeight: "600", color: c.foreground, textAlign: "center" }}>{title}</Text>
      {text ? <Text style={{ maxWidth: 480, fontSize: type.body.fontSize, color: c.foregroundMuted, textAlign: "center" }}>{text}</Text> : null}
      {children ? <View style={{ marginTop: space[2] }}>{children}</View> : null}
    </View>
  );
}

// The empty column slot and the drop slot: a dashed outline, no text.
export function Slot({ color, height = 64 }: { color: string; height?: number }) {
  return <View style={{ height, borderRadius: radius.card, borderWidth: 1, borderStyle: "dashed", borderColor: color }} />;
}

/* ---------- Settings: one row anatomy (docs/design.md 9.1) ---------- */

// A titled card of setting rows on surface1 with hairline dividers. Rows divide themselves (SettingRow `first`) through the
// group, so a row that is conditionally absent never leaves a stray line.
export function SettingGroup({ title, tip, aside, children }: { title: string; tip?: ReactNode; aside?: ReactNode; children: ReactNode }) {
  const { c } = useUi();
  const rows = (Array.isArray(children) ? children.flat(2) : [children]).filter((x) => x !== null && x !== false && x !== undefined);
  return (
    <View style={{ gap: space[2] }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], minHeight: 20 }}>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space[1] }}>
          <Text accessibilityRole="header" style={{ flexShrink: 1, fontSize: type.section.fontSize, lineHeight: type.section.lineHeight, fontWeight: type.section.fontWeight, color: c.foreground }}>{title}</Text>
          {tip}
        </View>
        {aside}
      </View>
      <View style={{ backgroundColor: c.surface1, borderRadius: radius.panel, borderWidth: 1, borderColor: c.border, overflow: "hidden" }}>
        {rows.map((r, i) => (
          <View key={(r as { key?: string }).key ?? i} style={{ borderTopWidth: i ? 1 : 0, borderColor: c.border }}>{r}</View>
        ))}
      </View>
    </View>
  );
}

// label, control, optional source badge and trailing button. Wide: a 200 px label column (280 px for monospace
// dotted keys, docs/design.md 1.7), the control beside it. Compact: the label above the control; `inline`
// (a switch) keeps the control on the label's line. `error` and `note` (status, never advice) sit under the control.
// A monospace dotted label wraps only after a dot: on web a `wbr` break, on native nested text pieces.
// Both add no copied character, so copying gives the exact key on every host.
function DottedText({ text, style }: { text: string; style: object }) {
  return (
    <Text selectable numberOfLines={undefined} style={style}>
      {Platform.OS === "web"
        ? splitDottedKey(text).map((seg, i, arr) => (
          <Text key={i}>{seg}{i < arr.length - 1 ? createElement("wbr" as never) : null}</Text>
        ))
        : splitDottedKey(text).map((seg, i) => (
          <Text key={i}>{seg}</Text>
        ))}
    </Text>
  );
}

// The label of a row. With `keyLine` (a plain label), the config key sits below it as a muted mono line (client/setting-labels.ts).
function RowLabel(p: { label: string; mono?: boolean; wrapLabel?: boolean; keyLine?: string }) {
  const { c } = useUi();
  const body = { fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "500", color: c.foreground } as const;
  if (p.keyLine) {
    return (
      <View style={{ gap: space[1] }}>
        <Text numberOfLines={p.wrapLabel ? undefined : 2} style={body}>{p.label}</Text>
        <DottedText text={p.keyLine} style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted, fontFamily: MONO }} />
      </View>
    );
  }
  if (p.mono && p.wrapLabel && p.label.includes(".")) return <DottedText text={p.label} style={{ ...body, fontFamily: MONO }} />;
  return <Text selectable={p.mono} numberOfLines={p.wrapLabel ? undefined : 2} style={{ ...body, fontFamily: p.mono ? MONO : undefined }}>{p.label}</Text>;
}

export function SettingRow(p: { label: string; children?: ReactNode; badge?: ReactNode; trailing?: ReactNode; error?: string | null; note?: ReactNode; inline?: boolean; mono?: boolean; wrapLabel?: boolean; keyLine?: string }) {
  const { compact } = useUi();
  const label = <RowLabel label={p.label} mono={p.mono} wrapLabel={p.wrapLabel} keyLine={p.keyLine} />;
  const side = p.badge || p.trailing ? <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>{p.badge}{p.trailing}</View> : null;
  const below = p.error || p.note ? <View style={{ gap: space[1] }}>{p.note}{p.error ? <InlineError text={p.error} /> : null}</View> : null;
  if (compact) {
    return (
      <View style={{ minHeight: 52, paddingHorizontal: space[4], paddingVertical: space[3], gap: space[2] }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], minHeight: 28 }}>
          <View style={{ flex: 1, minWidth: 0 }}>{label}</View>
          {p.inline ? p.children : null}
          {side}
        </View>
        {p.inline ? null : <View style={{ alignItems: "flex-start", gap: space[1] }}>{p.children}</View>}
        {below}
      </View>
    );
  }
  return (
    <View style={{ minHeight: 52, paddingHorizontal: space[4], paddingVertical: space[2] + optical, flexDirection: "row", alignItems: "center", gap: space[4] }}>
      <View style={{ width: p.mono || p.keyLine ? MONO_LABEL_WIDTH : 200, flexShrink: 0 }}>{label}</View>
      <View style={{ flex: 1, minWidth: 0, gap: space[1], alignItems: "flex-start" }}>{p.children}{below}</View>
      {side}
    </View>
  );
}

// An on/off control. The thumb moves by transform on `snap` from wherever it is, so a second tap mid-way reverses it; under
// reduce motion it lands at once. The on/off state, the track and the callback update before the thumb moves.
export function Switch({ value, onValueChange, label, disabled }: { value: boolean; onValueChange(v: boolean): void; label: string; disabled?: boolean }) {
  const { c, touch, reduceMotion } = useUi();
  const x = useAnimatedValue(value ? 16 : 0);
  const mounted = useRef(false);
  useEffect(() => {
    const to = value ? 16 : 0;
    if (!mounted.current || reduced("translate", reduceMotion)) x.setValue(to);
    else springTo(x, to, "snap");
    mounted.current = true;
  }, [value, reduceMotion, x]);
  return (
    <Press accessibilityRole="switch" accessibilityLabel={label} aria-checked={value} accessibilityState={{ checked: value }} disabled={disabled} hover={false} hitSlop={touch ? undefined : 8}
      onPress={() => onValueChange(!value)}
      style={{ ...(touch ? touchBox : null), alignItems: "center", justifyContent: "center" }}>
      <View style={{ width: 36, height: 20, borderRadius: radius.pill, padding: HAIRLINE, justifyContent: "center", borderWidth: HAIRLINE, borderColor: value ? c.statusSuccess : c.border, backgroundColor: value ? c.statusSuccess : c.surface2 }}>
        <Animated.View style={{ width: 16, height: 16, borderRadius: radius.card, backgroundColor: c.surface0, transform: [{ translateX: x }] }} />
      </View>
    </Press>
  );
}

// A percent slider, 1 to 100, step 1 (docs/design.md 14.3). A drag or a press on the track moves only this value.
// Keyboard (web): arrows ±1, PageUp and PageDown ±10, Home 1, End 100. A screen reader's increment and decrement move ±5.
// The press target is 44 px high. `focusRef` lets the parent move focus to the slider.
export function PercentSlider({ value, onChange, label, hint, disabled, focusRef }: {
  value: number; onChange(v: number): void; label: string; hint?: string; disabled?: boolean; focusRef?: (el: unknown) => void;
}) {
  const { c, compact } = useUi();
  const [width, setWidth] = useState(0);
  const height = compact ? 32 : 28;
  const fill = disabled ? c.foregroundMuted : c.accent;
  const setAt = (x: number) => { if (!disabled && width) onChange(percentAt(x, width)); };
  const onKeyDown = (e: { key: string; preventDefault(): void }) => {
    const to = disabled ? null : percentStep(value, e.key);
    if (to === null) return;
    e.preventDefault();
    onChange(to);
  };
  const webProps = Platform.OS === "web" ? ({ onKeyDown, tabIndex: disabled ? -1 : 0 } as object) : {};
  const slop = (44 - height) / 2;
  return (
    <View ref={focusRef as never} accessible accessibilityRole="adjustable" accessibilityLabel={label} accessibilityHint={hint}
      accessibilityValue={{ min: PERCENT_MIN, max: PERCENT_MAX, now: value, text: `${value}%` }} accessibilityState={{ disabled: !!disabled }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(e) => {
        if (disabled) return;
        onChange(clampPercent(value + (e.nativeEvent.actionName === "increment" ? PERCENT_ACTION_STEP : -PERCENT_ACTION_STEP)));
      }}
      hitSlop={{ top: slop, bottom: slop }}
      onStartShouldSetResponder={() => !disabled} onMoveShouldSetResponder={() => !disabled} onResponderTerminationRequest={() => false}
      onResponderGrant={(e) => setAt(e.nativeEvent.locationX)} onResponderMove={(e) => setAt(e.nativeEvent.locationX)}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)} {...webProps}
      style={{ height, justifyContent: "center" }}>
      <View pointerEvents="none" style={{ height: 4, marginHorizontal: SLIDER_THUMB / 2, borderRadius: radius.pill, backgroundColor: c.surface2, overflow: "hidden" }}>
        <View style={{ width: `${((value - PERCENT_MIN) / (PERCENT_MAX - PERCENT_MIN)) * 100}%`, height: 4, backgroundColor: fill }} />
      </View>
      <View pointerEvents="none" style={{ position: "absolute", left: thumbCenter(value, width) - SLIDER_THUMB / 2, width: SLIDER_THUMB, height: SLIDER_THUMB, borderRadius: radius.pill, backgroundColor: c.surface0, borderWidth: 2, borderColor: fill }} />
    </View>
  );
}

// The one text field of a settings row. Uncontrolled (typing never resets the cursor): the parent holds the draft and
// bumps `resetKey` to show another value.
export function SettingInput(p: { value: string; onChangeText(t: string): void; placeholder?: string; label: string; invalid?: boolean; secure?: boolean; mono?: boolean; resetKey?: string | number; autoFocus?: boolean; keyboardType?: "default" | "numeric"; returnKeyType?: ReturnKeyTypeOptions; onSubmitEditing?: () => void }) {
  const { c, compact, touch } = useUi();
  return (
    <TextInput key={p.resetKey} autoFocus={p.autoFocus && !touch} defaultValue={p.value} onChangeText={p.onChangeText} placeholder={p.placeholder} placeholderTextColor={c.foregroundMuted}
      accessibilityLabel={p.label} secureTextEntry={p.secure} autoCapitalize="none" autoCorrect={false} keyboardType={p.keyboardType} returnKeyType={p.returnKeyType} onSubmitEditing={p.onSubmitEditing}
      style={{
        alignSelf: "stretch", maxWidth: 420, minHeight: touch ? 44 : 36, paddingHorizontal: space[3], borderRadius: radius.control, borderWidth: 1,
        borderColor: p.invalid ? c.statusDanger : c.border, backgroundColor: c.surface0, color: c.foreground,
        fontSize: compact ? INPUT_FONT_COMPACT : type.body.fontSize, fontFamily: p.mono ? MONO : undefined,
      }} />
  );
}

// A menu that opens from its trigger (wide). `anchor` is the trigger's box in window coordinates (View.measureInWindow), null
// when closed. It grows from the trigger's corner on `snap` (scale and opacity), flips above near the bottom, closes on an outside
// press or Escape. Content is re-provided with the UI context: a Modal renders outside the plugin tree on native.
export function AnchoredMenu({ anchor, onClose, label, children }: { anchor: { x: number; y: number; width: number; height: number } | null; onClose(): void; label: string; children: ReactNode }) {
  const inherited = useUi();
  const ui = useMemo(() => (inherited.c === inherited.base ? inherited : { ...inherited, c: inherited.base }), [inherited]);
  const win = useWindowDimensions();
  const t = useT();
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const k = useAnimatedValue(0);
  const place = anchor && size ? menuPlacement(anchor, size, win) : null;
  const placed = !!place;
  useEffect(() => {
    if (!placed) { k.setValue(0); return; }
    if (reduced("scale", ui.reduceMotion)) k.setValue(1);
    else springTo(k, 1, "snap");
  }, [k, placed, ui.reduceMotion]);
  if (!anchor) return null;
  const { c } = ui;
  return (
    <RNModal transparent visible animationType="none" onRequestClose={onClose} onDismiss={() => setSize(null)}>
      <UiContext.Provider value={ui}>
        <View style={{ flex: 1 }}>
          {/* The backdrop is a sibling behind the menu, not its parent: a press on the menu's own padding or a disabled item must not close it, and the items stay reachable to assistive technology. */}
          <Pressable accessibilityLabel={t("kit.closeA11y", { label })} onPress={onClose} style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }} />
          <Animated.View accessibilityRole="menu" accessibilityLabel={label} onLayout={(e) => setSize({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}
            style={[{ position: "absolute", left: place?.left ?? 0, top: place?.top ?? 0, width: 240, padding: space[1], borderRadius: radius.card, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, ...lift(c.surface0), opacity: place ? k : 0, transformOrigin: place?.from === "bottom" ? "100% 100%" : "100% 0%", transform: [{ scale: k.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1] }) }] }]}>
            {children}
          </Animated.View>
        </View>
      </UiContext.Provider>
    </RNModal>
  );
}

// A circled "i" trigger that opens one anchored definition panel (docs/design.md 13.8).
// Uses menuPlacement and the snap spring of AnchoredMenu (instant under reduce motion).
// Closes on an outside press, Escape, a second press, another InfoTip opening, or unmount.
export function InfoTip({ id, content }: { id?: string; content: InfoTipData }) {
  const inherited = useUi();
  const ui = useMemo(() => (inherited.c === inherited.base ? inherited : { ...inherited, c: inherited.base }), [inherited]);
  const win = useWindowDimensions();
  const t = useT();
  const autoId = useId();
  const tipId = id ?? autoId;
  const activeId = useSyncExternalStore(tipStore.subscribe, tipStore.current, tipStore.current);
  const triggerRef = useRef<View | null>(null);
  const [anchor, setAnchor] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const isOpen = activeId === tipId && anchor !== null;
  const close = useCallback(() => {
    tipStore.close(tipId);
    setAnchor(null);
    setSize(null);
  }, [tipId]);
  useEffect(() => () => { tipStore.close(tipId); }, [tipId]);
  useEffect(() => {
    if (!isOpen || Platform.OS !== "web" || !webDoc) return;
    const onKeyDown = (e: { key?: string }) => { if (e.key === "Escape") close(); };
    webDoc.addEventListener("keydown", onKeyDown);
    return () => webDoc.removeEventListener("keydown", onKeyDown);
  }, [isOpen, close]);
  const k = useAnimatedValue(0);
  const panelWidth = tipPanelWidth(win.width);
  const place = isOpen && anchor && size ? menuPlacement(anchor, size, win, 4, TIP_MARGIN) : null;
  const placed = !!place;
  useEffect(() => {
    if (!placed) { k.setValue(0); return; }
    if (reduced("scale", ui.reduceMotion)) k.setValue(1);
    else springTo(k, 1, "snap");
  }, [k, placed, ui.reduceMotion]);
  const onPress = () => {
    if (isOpen) { close(); return; }
    triggerRef.current?.measureInWindow((x, y, width, height) => {
      setAnchor({ x, y, width, height });
      tipStore.open(tipId);
    });
  };
  const { c, touch } = inherited;
  const panelC = ui.c;
  const tipTouchReach = space[2] + optical;
  const label = t("kit.definitionA11y", { title: content.title });
  const rows = infoTipRows(content, t);
  return (
    <View ref={triggerRef} collapsable={false}>
      {/* On touch (phone web and native), expand Press to 44 x 44 with -10 margin so layout and the drawn 24 x 24 circle stay unchanged; react-native-web ignores hitSlop. */}
      <Press accessibilityRole="button" accessibilityLabel={label} aria-expanded={isOpen} accessibilityState={{ expanded: isOpen }}
        onPress={onPress} hover={false}
        style={touch
          ? { width: 44, height: 44, margin: -tipTouchReach, borderRadius: radius.pill, alignItems: "center", justifyContent: "center" }
          : { width: 24, height: 24, borderRadius: radius.pill, alignItems: "center", justifyContent: "center" }}>
        {(s) => (
          <View style={{ width: 24, height: 24, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: isOpen || s.hovered || s.pressed ? c.surface2 : "transparent" }}>
            <Icon name="Info" size={16} color={isOpen || s.hovered || s.pressed ? c.foreground : c.foregroundMuted} />
          </View>
        )}
      </Press>
      {isOpen ? (
        <RNModal transparent visible animationType="none" onRequestClose={close} onDismiss={() => setSize(null)}>
          <UiContext.Provider value={ui}>
            <View style={{ flex: 1 }}>
              <Pressable accessibilityLabel={t("kit.closeA11y", { label: content.title })} onPress={close} style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }} />
              <Animated.View accessibilityLabel={label} onLayout={(e) => setSize({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}
                style={[{ position: "absolute", left: place?.left ?? 0, top: place?.top ?? 0, width: panelWidth, padding: space[3], gap: space[2], borderRadius: radius.card, borderWidth: HAIRLINE, borderColor: panelC.border, backgroundColor: panelC.surface2, ...lift(panelC.surface0), opacity: place ? k : 0, transformOrigin: place?.from === "bottom" ? "100% 100%" : "100% 0%", transform: [{ scale: k.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1] }) }] }]}>
                <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "600", color: panelC.foreground }}>{content.title}</Text>
                <View style={{ gap: space[1] + optical }}>
                  {rows.map(([term, value], i) => (
                    <View key={`${term}-${i}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: space[2] }}>
                      <Text style={{ width: 84, flexShrink: 0, fontSize: type.meta.fontSize, lineHeight: type.body.lineHeight, color: panelC.foregroundMuted }}>{term}</Text>
                      <Text style={{ flex: 1, minWidth: 0, fontSize: type.meta.fontSize, lineHeight: type.body.lineHeight, color: panelC.foreground }}>{value}</Text>
                    </View>
                  ))}
                </View>
              </Animated.View>
            </View>
          </UiContext.Provider>
        </RNModal>
      ) : null}
    </View>
  );
}

// A link to one GitHub issue or PR: `#<n>` in linkColor (contrast >= 4.5:1 on surface1) and the single-line title
// (or muted "Title not loaded"), opening the issue on GitHub through open() (docs/design.md 13.8).
export function IssueLink({ repo, number, title, size = "body" }: { repo: string; number: number; title?: string | null; size?: "meta" | "body" }) {
  const { c, touch } = useUi();
  const t = useT();
  const trimmed = title?.trim();
  const hasTitle = Boolean(trimmed);
  const text = hasTitle ? trimmed! : t("kit.titleNotLoaded");
  const hint = t("kit.opensOnGithub");
  const sz = type[size];
  const color = linkColor(c);
  return (
    <Press hover={false} accessibilityRole="link" accessibilityLabel={issueLinkLabel(number, title, t)} accessibilityHint={hint} title={hint}
      onPress={() => open(issueUrl(repo, number))}
      style={{ flexDirection: "row", alignItems: touch ? "center" : "baseline", gap: space[1] + optical, minWidth: 0, flexShrink: 1, ...(touch ? { minHeight: 44 } : null) }}>
      {(s) => (
        <>
          <Text style={{ fontSize: sz.fontSize, lineHeight: sz.lineHeight, fontWeight: "500", color, fontVariant: TABULAR, flexShrink: 0 }}>{`#${number}`}</Text>
          <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontSize: sz.fontSize, lineHeight: sz.lineHeight, color: hasTitle ? c.foreground : c.foregroundMuted, textDecorationLine: s.hovered ? "underline" : "none" }}>{text}</Text>
        </>
      )}
    </Press>
  );
}
