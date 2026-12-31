// The quota thresholds of a provider card on the Machine page (docs/design.md 14): the two values on the front, the back
// with one slider for each value, the flip between the two faces, and the Auto switch.
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, Animated, Easing, findNodeHandle, Platform, Text, View, type ViewStyle } from "react-native";
import type { Thresholds } from "../shared/panel";
import type { ThresholdField } from "./answered";
import { useT } from "./i18n";
import { useBoardTimeZone } from "./language";
import { HAIRLINE, PercentSlider, Press, Spinner, useUi } from "./kit";
import { FLIP_FADE_MS, FLIP_IN, FLIP_OUT, FLIP_PERSPECTIVE, reduced, SAVED_FADE_MS, SAVED_HOLD_MS, springTo, useAnimatedValue } from "./motion";
import { autoSwitchColors, sourceMark, sourceText, THRESHOLD_FIELDS } from "./thresholds";
import { TABULAR, optical, radius, space, type } from "./tokens";
import { useLatest } from "./useLatest";

const web = Platform.OS === "web";
const useNativeDriver = !web;
const WORD = { pausePercent: "engine.thresholds.session", weeklyAskPercent: "engine.thresholds.week" } as const;
const FRONT_A11Y = { pausePercent: "engine.thresholds.sessionA11y", weeklyAskPercent: "engine.thresholds.weekA11y" } as const;
const SLIDER_A11Y = { pausePercent: "engine.thresholds.sessionSlider", weeklyAskPercent: "engine.thresholds.weekSlider" } as const;
// The visually hidden text of a web live region.
const HIDDEN: ViewStyle = { position: "absolute", width: 1, height: 1, overflow: "hidden", opacity: 0 };

export type Values = Record<ThresholdField, number>;
export type SaveState = "edit" | "saving" | "failed";
type Translate = ReturnType<typeof useT>;

// Moves focus (web) or the screen reader focus (native) to a control.
export function focusOn(el: unknown) {
  if (!el) return;
  if (web) return void (el as { focus?: () => void }).focus?.();
  const tag = findNodeHandle(el as never);
  if (tag) AccessibilityInfo.setAccessibilityFocus(tag);
}

// The name of a mark is its tooltip (web) and its accessible name.
const titled = (name: string) => (web ? ({ title: name } as object) : {});

function SourceMark({ th, field, t }: { th: Thresholds; field: ThresholdField; t: Translate }) {
  const { c } = useUi();
  const zone = useBoardTimeZone();
  const mark = sourceMark(th.source[field]);
  if (mark === "none") return null;
  const name = sourceText(th.source[field], t, zone);
  return (
    <View accessible accessibilityLabel={name} {...titled(name)} style={{ width: 12, height: 12, alignItems: "center", justifyContent: "center" }}>
      {mark === "lock" ? <Icon name="Lock" size={12} color={c.statusWarning} />
        : <View style={{ width: 10, height: 10, borderRadius: radius.pill, borderWidth: 1.5, borderStyle: "dotted", borderColor: c.foregroundMuted }} />}
    </View>
  );
}

// The check mark after a saved figure: it holds for SAVED_HOLD_MS, then fades out in SAVED_FADE_MS.
function SavedMark({ onGone }: { onGone(): void }) {
  const { c } = useUi();
  const t = useT();
  const o = useAnimatedValue(1);
  const gone = useLatest(onGone);
  useEffect(() => {
    const a = Animated.sequence([Animated.delay(SAVED_HOLD_MS), Animated.timing(o, { toValue: 0, duration: SAVED_FADE_MS, useNativeDriver })]);
    a.start(({ finished }) => finished && gone.current());
    return () => a.stop();
  }, [o, gone]);
  return (
    <Animated.View accessible accessibilityLabel={t("engine.thresholds.saved")} style={{ opacity: o }}>
      <Icon name="Check" size={11} color={c.statusSuccess} />
    </Animated.View>
  );
}

// The two values on the front. Each is one button that flips the card. `saved`: the fields that show the check mark.
export function ThresholdButtons({ cardKey, th, values, expanded, hidden, saved, onOpen, onSavedGone, buttonRefs }: {
  cardKey: string; th: Thresholds; values: Values; expanded: boolean; hidden: boolean; saved: readonly ThresholdField[];
  onOpen(field: ThresholdField): void; onSavedGone(): void; buttonRefs: Record<ThresholdField, unknown>;
}) {
  const { c } = useUi();
  const t = useT();
  const zone = useBoardTimeZone();
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", maxWidth: "100%", alignItems: "center", columnGap: space[1], rowGap: space[1], minHeight: 28 }}>
      {/* The title only names the row: each chip label already carries the meaning, so a screen reader skips it. */}
      <Text accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ ...type.caption, color: c.foregroundMuted }}>{t("engine.thresholds.title")}</Text>
      {THRESHOLD_FIELDS.map((field) => (
        <Press key={field} ref={(el: unknown) => { buttonRefs[field] = el; }} focusable={!hidden} accessibilityRole="button"
          accessibilityLabel={t(FRONT_A11Y[field], { key: cardKey, value: values[field], source: sourceText(th.source[field], t, zone) })}
          aria-expanded={expanded} accessibilityState={{ expanded }} hitSlop={{ top: 12, bottom: 12 }} onPress={() => onOpen(field)}
          style={{ height: 20, paddingHorizontal: space[1], borderRadius: radius.pill, backgroundColor: c.surface2, flexDirection: "row", alignItems: "center", gap: optical }}>
          <Text style={{ ...type.caption, color: c.foregroundMuted }}>{t(WORD[field])}</Text>
          <Text style={{ ...type.caption, fontWeight: "600", fontVariant: TABULAR, color: th.enabled ? c.foreground : c.foregroundMuted }}>{values[field]}%</Text>
          {saved.includes(field) ? <SavedMark onGone={onSavedGone} /> : null}
        </Press>
      ))}
    </View>
  );
}

const doneWord = (saving: boolean, failed: boolean) => {
  if (saving) return "engine.thresholds.saving" as const;
  return failed ? "engine.thresholds.retry" as const : "engine.thresholds.done" as const;
};

// The back: one row and one slider for each value, and the actions. Marks show the source and the save state.
export function ThresholdBack({ cardKey, th, saved, draft, onDraft, state, error, legacy, onCancel, onDone, sliderRefs }: {
  cardKey: string; th: Thresholds; saved: Values; draft: Values; onDraft(field: ThresholdField, v: number): void; state: SaveState;
  error: string | null; legacy: boolean; onCancel(): void; onDone(): void; sliderRefs: Record<ThresholdField, unknown>;
}) {
  const { c, compact, reduceMotion } = useUi();
  const t = useT();
  const zone = useBoardTimeZone();
  const saving = state === "saving";
  const failed = state === "failed";
  const message = error ? t("engine.thresholds.failed", { message: error }) : "";
  useEffect(() => {
    if (failed && message && !web) AccessibilityInfo.announceForAccessibility(message);
  }, [failed, message]);
  const action = { height: compact ? 36 : 32, paddingHorizontal: space[2], borderRadius: radius.control, alignItems: "center", justifyContent: "center" } as const;
  const flag = (color: string, name: string, hide: boolean) => (
    <View accessible={!hide} accessibilityLabel={name} accessibilityElementsHidden={hide} importantForAccessibility={hide ? "no-hide-descendants" : "auto"} {...titled(name)}
      style={{ width: 20, height: 20, borderRadius: radius.pill, backgroundColor: color, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ ...type.caption, fontWeight: "700", color: c.surface1 }}>!</Text>
    </View>
  );
  return (
    <View accessibilityRole="none" accessibilityLabel={t("engine.thresholds.group", { key: cardKey })} {...(web ? ({ role: "group" } as object) : {})}
      style={{ flex: 1, padding: space[2], gap: space[1], justifyContent: "space-between", backgroundColor: c.surface1, borderRadius: radius.panel }}>
      <View style={{ gap: space[1] }}>
        {THRESHOLD_FIELDS.map((field) => {
          const locked = th.source[field].kind === "override";
          return (
            <View key={field}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
                <Text style={{ ...type.meta, fontWeight: "500", color: c.foreground }}>{t(WORD[field])}</Text>
                <SourceMark th={th} field={field} t={t} />
                <Text style={{ ...type.section, marginLeft: "auto", fontVariant: TABULAR, color: draft[field] !== saved[field] ? c.accent : c.foreground }}>{draft[field]}%</Text>
              </View>
              <PercentSlider value={draft[field]} onChange={(v) => onDraft(field, v)} label={t(SLIDER_A11Y[field])} hint={sourceText(th.source[field], t, zone)}
                disabled={saving || legacy || locked} focusRef={(el) => { sliderRefs[field] = el; }} />
            </View>
          );
        })}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
        {failed ? flag(c.statusDanger, message, true) : null}
        {legacy && !failed ? flag(c.statusWarning, t("engine.thresholds.legacy"), false) : null}
        {web ? <Text accessibilityRole="alert" style={HIDDEN}>{failed ? message : ""}</Text> : null}
        <View style={{ flex: 1 }} />
        <Press accessibilityRole="button" accessibilityLabel={t("engine.thresholds.cancel")} disabled={saving} hitSlop={{ top: (44 - action.height) / 2, bottom: (44 - action.height) / 2 }} onPress={onCancel} style={action}>
          <Text style={{ ...type.body, fontWeight: "600", color: c.foregroundMuted }}>{t("engine.thresholds.cancel")}</Text>
        </Press>
        <Press accessibilityRole="button" disabled={legacy} dim={!saving} aria-disabled={saving || legacy} aria-busy={saving}
          accessibilityLabel={t(doneWord(saving, failed))}
          hitSlop={{ top: (44 - action.height) / 2, bottom: (44 - action.height) / 2 }} onPress={() => { if (!saving) onDone(); }}
          style={{ ...action, minWidth: 72, backgroundColor: failed ? c.statusDanger : c.accent, opacity: saving ? 0.7 : 1 }}>
          {/* While saving: a spinner, or with reduced motion the word Saving, because a still spinner shows no work. */}
          {saving && !reduceMotion ? <Spinner color={c.surface1} /> : (
            <Text style={{ ...type.body, fontWeight: "600", color: c.surface1 }}>{t(doneWord(saving, failed))}</Text>
          )}
        </Press>
      </View>
    </View>
  );
}

// One card with a front and a back. The front sets the size; the back lies on the same box. The card turns 180° around
// its vertical axis (FLIP_IN, FLIP_OUT); reduced motion: a crossfade in place. A new turn starts from the current angle.
// The hidden face is out of the accessibility tree and takes no pointer. `onTurned(flipped)` runs when a turn ends.
export function FlipCard({ flipped, front, back, onTurned, style }: { flipped: boolean; front: ReactNode; back: ReactNode; onTurned(flipped: boolean): void; style: ViewStyle }) {
  const { reduceMotion } = useUi();
  const turn = useAnimatedValue(flipped ? 1 : 0);
  // The back stays mounted from a turn to it until the turn back ends.
  const [backShown, setBackShown] = useState(flipped);
  if (flipped && !backShown) setBackShown(true);
  const mounted = useRef(false);
  const turned = useLatest(onTurned);
  useEffect(() => {
    if (!mounted.current) { mounted.current = true; return; }
    const curve = flipped ? FLIP_IN : FLIP_OUT;
    const fade = reduced("translate", reduceMotion);
    const a = Animated.timing(turn, { toValue: flipped ? 1 : 0, duration: fade ? FLIP_FADE_MS : curve.ms, easing: fade ? Easing.linear : Easing.bezier(curve.bezier[0], curve.bezier[1], curve.bezier[2], curve.bezier[3]), useNativeDriver });
    a.start(({ finished }) => {
      if (!finished) return;
      if (!flipped) setBackShown(false);
      turned.current(flipped);
    });
    return () => a.stop();
  }, [flipped, reduceMotion, turn, turned]);
  const fade = reduced("translate", reduceMotion);
  const face = (from: number, to: number, opacity: [number, number]) => (fade
    ? { opacity: turn.interpolate({ inputRange: [0, 1], outputRange: opacity }) }
    : { backfaceVisibility: "hidden" as const, transform: [{ perspective: FLIP_PERSPECTIVE }, { rotateY: turn.interpolate({ inputRange: [0, 1], outputRange: [`${from}deg`, `${to}deg`] }) }] });
  const hide = (hidden: boolean) => (hidden
    ? { accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants" as const, pointerEvents: "none" as const, ...(web ? ({ inert: true } as object) : {}) }
    : { pointerEvents: "auto" as const });
  return (
    <View style={style}>
      <Animated.View {...hide(flipped)} style={[{ flexGrow: 1 }, face(0, 180, [1, 0])]}>{front}</Animated.View>
      {backShown ? (
        <Animated.View {...hide(!flipped)} style={[{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }, face(180, 360, [0, 1])]}>{back}</Animated.View>
      ) : null}
    </View>
  );
}

// The Auto switch of a provider card (docs/design.md 14.2): on runs Auto, off runs Off. The size of the board `Switch`
// (a 36 by 20 track, a 16 thumb): on is the green track, off a grey one. The thumb slides on `snap`, at once with reduced motion.
export function AutoSwitch({ on, label, hint, disabled, onPress }: { on: boolean; label: string; hint: string; disabled: boolean; onPress(): void }) {
  const { c, reduceMotion } = useUi();
  const colors = autoSwitchColors(c);
  const x = useAnimatedValue(on ? 16 : 0);
  const k = useAnimatedValue(on ? 1 : 0);
  const mounted = useRef(false);
  useEffect(() => {
    const to = on ? 16 : 0;
    if (!mounted.current || reduced("translate", reduceMotion)) x.setValue(to);
    else springTo(x, to, "snap");
    if (!mounted.current) k.setValue(on ? 1 : 0);
    else Animated.timing(k, { toValue: on ? 1 : 0, duration: 200, useNativeDriver: false }).start();
    mounted.current = true;
  }, [on, reduceMotion, x, k]);
  return (
    <Press accessibilityRole="switch" accessibilityLabel={label} accessibilityHint={hint} aria-checked={on} accessibilityState={{ checked: on }}
      disabled={disabled} hover={false} hitSlop={{ top: 10, bottom: 10, left: 4, right: 4 }} onPress={onPress}
      style={{ minHeight: 24, justifyContent: "center", marginRight: -space[1] / 2 }}>
      <Animated.View style={{ width: 36, height: 20, borderRadius: radius.pill, padding: HAIRLINE * 2, justifyContent: "center", backgroundColor: k.interpolate({ inputRange: [0, 1], outputRange: [colors.off, colors.on] }) }}>
        <Animated.View style={{ width: 16, height: 16, borderRadius: radius.pill, backgroundColor: on ? colors.onInk : colors.offThumb, transform: [{ translateX: x }] }} />
      </Animated.View>
    </Press>
  );
}
