// UI pieces shared by the boards (Screen.tsx) and New request (Requests.tsx), on the host's tokens.
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, type ToastApi } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Animated, Platform, Pressable, Text, View, type PressableProps, type ViewStyle } from "react-native";
import { GH_SIGNED_OUT } from "../shared/contracts";
import { errorText } from "./format";
import { reduced, springTo, useAnimatedValue, useCountPop, useEnter, usePressScale } from "./motion";
import { hoverStep } from "./tint";
import { lift, radius, space, tabStep, TABULAR, type } from "./tokens";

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
export type PressState = { pressed: boolean; hovered?: boolean; focused?: boolean };

// Keyboard focus shows a ring; a mouse click that focuses does not. One module flag: a key press sets it, a pointer press clears it.
let keyboardFocus = false;
// The client is typed without the DOM lib, so the web document is reached through globalThis.
const webDoc = (globalThis as { document?: { addEventListener(type: string, fn: () => void, capture: boolean): void } }).document;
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
}) {
  const { c, reduceMotion } = useUi();
  const scale = usePressScale(reduceMotion);
  const [focus, setFocus] = useState(false);
  const styleOf = (s: PressLook) => (typeof style === "function" ? style(s) : style ?? {});
  return (
    <Pressable {...rest} disabled={disabled} accessibilityState={{ ...rest.accessibilityState, disabled: !!disabled }}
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
export function PickRow({ label, current, onPress, detail, disabled }: { label: string; current: boolean; onPress(): void; detail?: ReactNode; disabled?: boolean }) {
  const { c, compact } = useUi();
  const inert = current || !!disabled;
  return (
    <Press accessibilityRole="button" accessibilityState={{ selected: current }} disabled={inert} dim={false} onPress={onPress}
      style={{ minHeight: compact ? 48 : 44, paddingHorizontal: space[4], borderRadius: radius.control, flexDirection: "row", alignItems: "center", gap: space[2] }}>
      <Text numberOfLines={1} style={{ flex: 1, fontSize: type.title.fontSize, fontWeight: type.title.fontWeight, color: inert ? c.foregroundMuted : c.foreground }}>{label}</Text>
      {detail}
      {current ? <Icon name="Check" size={16} color={c.foregroundMuted} /> : null}
    </Press>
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
  kind: "quiet" | "secondary" | "accent" | "primary" | "warning" | "danger"; label: ReactNode; a11y: string; onPress(): void;
  icon?: string; iconRight?: string; disabled?: boolean; full?: boolean; expanded?: boolean;
}) {
  const { c, touch } = useUi();
  const fg = p.kind === "accent" ? c.accentForeground : p.kind === "primary" ? c.surface0 : p.kind === "warning" ? c.statusWarning : p.kind === "danger" ? c.statusDanger : p.kind === "quiet" ? c.foregroundMuted : c.foreground;
  return (
    <Press accessibilityRole="button" accessibilityLabel={p.a11y} aria-expanded={p.expanded} disabled={p.disabled} onPress={p.onPress}
      hitSlop={touch ? undefined : 2}
      style={{
        minHeight: touch || p.full ? 44 : 32, paddingHorizontal: p.kind === "quiet" ? space[2] : space[3], borderRadius: radius.control, flexDirection: "row", alignItems: "center",
        justifyContent: "center", gap: 6, alignSelf: p.full ? "stretch" : undefined,
        borderWidth: p.kind === "warning" || p.kind === "danger" ? 1 : 0, borderColor: p.kind === "warning" ? c.statusWarning : p.kind === "danger" ? c.statusDanger : "transparent",
        backgroundColor: p.kind === "accent" ? c.accent : p.kind === "primary" ? c.foreground : p.kind === "secondary" || p.kind === "warning" || p.kind === "danger" ? c.surface2 : "transparent",
      }}>
      {p.icon ? <Icon name={p.icon} size={14} color={fg} /> : null}
      <Text style={{ fontSize: type.body.fontSize, fontWeight: p.kind === "quiet" ? "500" : "600", color: fg }}>{p.label}</Text>
      {p.iconRight ? <Icon name={p.iconRight} size={14} color={fg} /> : null}
    </Press>
  );
}

export function IconButton(p: { icon: string; label: string; onPress(): void; busy?: boolean; pressed?: boolean }) {
  const { c, touch } = useUi();
  const size = touch ? 40 : 32;
  return (
    <Press accessibilityRole="button" accessibilityLabel={p.label} aria-pressed={p.pressed} aria-busy={p.busy}
      onPress={p.onPress} hitSlop={2}
      style={{ width: size, height: size, borderRadius: radius.control, alignItems: "center", justifyContent: "center", backgroundColor: p.pressed ? c.surface2 : "transparent" }}>
      {p.busy ? <ActivityIndicator size="small" color={c.foregroundMuted} />
        : <Icon name={p.icon} size={16} color={p.pressed ? c.foreground : c.foregroundMuted} />}
    </Press>
  );
}

// `detail` is the cause (a status, the server's words), muted after the short message.
export function Banner({ text, detail, onRetry, retryLabel = "Retry", children }: { text: string; detail?: string; onRetry?(): void; retryLabel?: string; children?: ReactNode }) {
  const { c, reduceMotion } = useUi();
  const enter = useEnter(true, { appear: true, reduceMotion });
  return (
    <Animated.View accessibilityRole="alert" style={[enter.style, { backgroundColor: c.surface1, borderWidth: 1, borderColor: c.statusDanger, borderRadius: radius.card, paddingVertical: 10, paddingHorizontal: space[3], gap: space[2] }]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Icon name="AlertCircle" size={16} color={c.statusDanger} />
        <Text style={{ flex: 1, fontSize: type.body.fontSize, color: c.foreground }}>
          {text}{detail ? <Text style={{ color: c.foregroundMuted }}>{` · ${detail}`}</Text> : null}
        </Text>
        {onRetry ? <Btn kind="secondary" label={retryLabel} a11y={retryLabel} onPress={onRetry} /> : null}
      </View>
      {children}
    </Animated.View>
  );
}

// The toast comes from the caller: this banner also renders inside Sheet, where host hooks are not safe on native.
export function GhBanner({ toast, onRetry }: { toast: ToastApi; onRetry?(): void }) {
  const { c } = useUi();
  const cmd = "gh auth login";
  return (
    <Banner text={GH_SIGNED_OUT} onRetry={onRetry} retryLabel="Check again">
      <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: c.surface2, borderRadius: radius.control, paddingLeft: space[2] }}>
        <Text selectable style={{ flex: 1, fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{cmd}</Text>
        <IconButton icon="Copy" label="Copy command" onPress={() => void copyText(cmd).then(() => toast.show("Copied"), () => toast.error("Couldn't copy"))} />
      </View>
    </Banner>
  );
}

export function InlineError({ text, onRetry }: { text: string; onRetry?(): void }) {
  const { c, reduceMotion } = useUi();
  const enter = useEnter(true, { appear: true, reduceMotion });
  return (
    <Animated.View accessibilityRole="alert" style={[enter.style, { flexDirection: "row", alignItems: "flex-start", gap: 6 }]}>
      <Icon name="AlertCircle" size={14} color={c.statusDanger} />
      <Text style={{ flexShrink: 1, fontSize: type.meta.fontSize, color: c.statusDanger }}>{text}</Text>
      {onRetry ? (
        <Press accessibilityRole="button" accessibilityLabel="Retry" onPress={onRetry} hitSlop={10} hover={false}>
          <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.statusDanger, textDecorationLine: "underline" }}>Retry</Text>
        </Press>
      ) : null}
    </Animated.View>
  );
}

// A small label with a count, a state dot or a check: tags, filters, status. `selected` fills it.
// `icon` (an icon name) and `tone` (a status color) make a result chip: the icon and the word carry the meaning, the color only backs it.
export function Chip(p: { label: string; dot?: string; check?: boolean; count?: number; selected?: boolean; icon?: string; tone?: string }) {
  const { c } = useUi();
  const fg = p.selected ? c.surface0 : p.tone ?? c.foreground;
  return (
    <View style={{ height: 20, flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: space[2], borderRadius: radius.pill, borderWidth: 1, borderColor: p.selected ? "transparent" : c.border, backgroundColor: p.selected ? c.foreground : c.surface2 }}>
      {p.dot ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: p.dot }} /> : null}
      {p.check ? <Icon name="Check" size={11} color={fg} /> : null}
      {p.icon ? <Icon name={p.icon} size={11} color={fg} /> : null}
      <Text style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: fg }}>{p.label}</Text>
      {p.count !== undefined ? <Text style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: p.selected ? fg : c.foregroundMuted, fontVariant: TABULAR }}>{p.count}</Text> : null}
    </View>
  );
}
export const Pill = Chip;

// One choice of a few, side by side. The indicator slides to the chosen segment on `snap`. Segments are equal width.
export function Segmented<T extends string>(p: { options: { value: T; label: string }[]; value: T; onChange(value: T): void; a11y: string }) {
  const { c, reduceMotion } = useUi();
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
      style={{ flexDirection: "row", padding: 2, borderRadius: radius.control, backgroundColor: c.surface2 }}>
      <Animated.View pointerEvents="none" style={{ position: "absolute", top: 2, bottom: 2, left: 2, width: seg, borderRadius: radius.control - 2, backgroundColor: c.surface0, transform: [{ translateX: x }] }} />
      {p.options.map((o) => (
        <Press key={o.value} accessibilityRole="tab" accessibilityLabel={o.label} accessibilityState={{ selected: o.value === p.value }} hover={false}
          onPress={() => p.onChange(o.value)} style={{ flex: 1, minHeight: 28, alignItems: "center", justifyContent: "center", borderRadius: radius.control - 2 }}>
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: o.value === p.value ? c.foreground : c.foregroundMuted }}>{o.label}</Text>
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
    <Animated.View style={[{ minWidth: 18, height: 18, paddingHorizontal: 5, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: c.foreground }, pop]}>
      <Text style={{ fontSize: type.caption.fontSize, fontWeight: "600", color: c.surface0, fontVariant: TABULAR }}>{count}</Text>
    </Animated.View>
  );
}

// The views of the board as underline tabs. Tabs take their text's width; a 2px ink under the chosen one slides to it on
// `snap` with transforms only (a 1px bar scaled to the tab's width). `value` null (no tab chosen) hides the ink. The first
// placement and reduce motion land at once. Each tab is a `tab` with its selected state; keyboard focus shows the Press ring.
export function Tabs<T extends string>(p: { options: { value: T; label: string; count?: number }[]; value: T | null; onChange(value: T): void; a11y: string }) {
  const { c, compact, reduceMotion } = useUi();
  const [spans, setSpans] = useState<Record<string, { x: number; w: number }>>({});
  const span = p.value === null ? undefined : spans[p.value];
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
  return (
    <View accessibilityRole="tablist" accessibilityLabel={p.a11y} {...webProps} style={{ flexDirection: "row", alignItems: "stretch" }}>
      {p.options.map((o, i) => {
        const on = o.value === p.value;
        const webTab = web ? ({ tabIndex: i === stop ? 0 : -1, ref: (el: { focus(): void } | null) => { els.current[o.value] = el; }, onFocus: () => { focused.current = o.value; } } as object) : {};
        return (
          <Press key={o.value} {...webTab} accessibilityRole="tab" accessibilityLabel={o.count ? `${o.label}, ${o.count}` : o.label} aria-selected={on} accessibilityState={{ selected: on }}
            onPress={() => p.onChange(o.value)} hitSlop={{ top: 4, bottom: 4 }}
            onLayout={(e) => {
              const { x: lx, width } = e.nativeEvent.layout;
              setSpans((cur) => (cur[o.value]?.x === lx && cur[o.value]?.w === width ? cur : { ...cur, [o.value]: { x: lx, w: width } }));
            }}
            style={{ height: compact ? 40 : 36, paddingHorizontal: space[3], borderRadius: radius.control, flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text style={{ fontSize: type.title.fontSize, fontWeight: type.title.fontWeight, color: on ? c.foreground : c.foregroundMuted }}>{o.label}</Text>
            {o.count ? <CountBadge count={o.count} /> : null}
          </Press>
        );
      })}
      <Animated.View pointerEvents="none"
        style={{ position: "absolute", left: 0, bottom: 0, width: 1, height: 2, backgroundColor: c.foreground, opacity: shown, transformOrigin: "0% 50%", transform: [{ translateX: x }, { scaleX: w }] }} />
    </View>
  );
}

// board: a card of the Tasks and Reviews boards. More room (12 x 14, gap 10), and on web the lift shadow with a 1 px rise while hovered.
// The wrapper is not a control (no role, not focusable): the title link and the buttons inside are.
export function Card({ children, outlined, board }: { children: ReactNode; outlined?: boolean; board?: boolean }) {
  const { c } = useUi();
  const border = outlined ? 2 : 1;
  const box: ViewStyle = board
    ? { backgroundColor: c.surface1, borderRadius: radius.card, borderWidth: border, borderColor: outlined ? c.accent : c.border, paddingVertical: space[3] + 1 - border, paddingHorizontal: 15 - border, gap: 10 }
    : { backgroundColor: c.surface1, borderRadius: radius.card, borderWidth: border, borderColor: outlined ? c.accent : c.border, padding: outlined ? 11 : space[3], gap: space[2] };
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
      <Text accessibilityRole="header" style={{ fontSize: 16, fontWeight: "600", color: c.foreground, textAlign: "center" }}>{title}</Text>
      {text ? <Text style={{ maxWidth: 480, fontSize: 13, color: c.foregroundMuted, textAlign: "center" }}>{text}</Text> : null}
      {children ? <View style={{ marginTop: space[2] }}>{children}</View> : null}
    </View>
  );
}

// The empty column slot and the drop slot: a dashed outline, no text.
export function Slot({ color, height = 64 }: { color: string; height?: number }) {
  return <View style={{ height, borderRadius: radius.card, borderWidth: 1, borderStyle: "dashed", borderColor: color }} />;
}
