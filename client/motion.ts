import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Easing, Platform } from "react-native";
import { EXIT_BEZIER, PRESS_SCALE, enterStart, exitMs, meterShouldAnimate, presenceMerge, reduced, spring, type Feel, type PresenceEntry } from "./motion-tokens";

export * from "./motion-tokens";

// Transform and opacity run on the native driver everywhere except web, where react-native-web has none.
const useNativeDriver = Platform.OS !== "web";

// The system Reduce Motion setting, read once and kept current. ApmScreen calls it once and shares it through useUi().
export function useReduceMotion() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    void AccessibilityInfo.isReduceMotionEnabled().then(setOn);
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", setOn);
    return () => sub.remove();
  }, []);
  return on;
}

// Every helper drives one Animated.Value. A new animation starts from wherever the value is now (Animated stops the
// running one first), so an interrupted press or a toggled panel never jumps back to its start.
export const springTo = (v: Animated.Value, toValue: number, feel: Feel) =>
  Animated.spring(v, { toValue, ...spring(feel), useNativeDriver }).start();
const exitTo = (v: Animated.Value, toValue: number, feel: Feel, done?: () => void) =>
  Animated.timing(v, { toValue, duration: exitMs(feel), easing: Easing.bezier(...EXIT_BEZIER), useNativeDriver }).start(({ finished }) => finished && done?.());

// One Animated.Value, created once and kept for the component's life (a lazy useState initializer, so no ref is read in render).
export function useAnimatedValue(initial: number) {
  return useState(() => new Animated.Value(initial))[0];
}

// A control that shrinks to PRESS_SCALE under the finger and springs back (`snap`). Spread `handlers` on the Pressable
// and put `style` on the Animated.View inside it. Reduce motion removes the scale.
export function usePressScale(reduceMotion = false) {
  const scale = useAnimatedValue(1);
  const to = useCallback((v: number) => (reduced("scale", reduceMotion) ? scale.setValue(1) : springTo(scale, v, "snap")), [scale, reduceMotion]);
  return useMemo(
    () => ({ style: { transform: [{ scale }] }, handlers: { onPressIn: () => to(PRESS_SCALE), onPressOut: () => to(1) } }),
    [scale, to],
  );
}

// Mount and unmount with motion. `mounted` stays true until the exit finishes, so render the element only while it is
// true and put `style` on it. Enter springs in (`feel`, default glide) from `distance` px below; `appear` plays the entry on mount too; exit fades and slides back on
// the accelerating curve in 65% of the entry time. Reduce motion keeps the opacity fade and drops the translate.
export function useEnter(visible: boolean, opts: { feel?: Feel; distance?: number; reduceMotion?: boolean; appear?: boolean } = {}) {
  const { feel = "glide", distance = 8, reduceMotion = false, appear = false } = opts;
  const progress = useAnimatedValue(enterStart(visible, appear));
  const [mounted, setMounted] = useState(visible);
  // Becoming visible mounts at once (adjusted during render); the exit callback below unmounts.
  if (visible && !mounted) setMounted(true);
  useEffect(() => {
    if (visible) {
      springTo(progress, 1, feel);
    } else exitTo(progress, 0, feel, () => setMounted(false));
    return () => progress.stopAnimation();
  }, [visible, feel, progress]);
  const dy = reduced("translate", reduceMotion) ? 0 : distance;
  const style = useMemo(
    () => ({ opacity: progress, transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [dy, 0] }) }] }),
    [progress, dy],
  );
  return { mounted: mounted || visible, style };
}

// A meter's fill (0..1) for `scaleX`. It starts at the current fraction, so nothing animates on mount; it springs with
// `glide` only when the fraction really changes, and sets it at once under reduce motion.
export function useMeter(fraction: number, reduceMotion = false) {
  const v = useAnimatedValue(fraction);
  const last = useRef(fraction);
  useEffect(() => {
    if (!meterShouldAnimate(last.current, fraction)) return;
    last.current = fraction;
    if (reduced("scale", reduceMotion)) {
      v.stopAnimation();
      v.setValue(fraction);
    } else springTo(v, fraction, "glide");
  }, [fraction, reduceMotion, v]);
  return v;
}

// A count that eases to its new value with `pop` (it may overshoot a little, so the shown number is rounded). The number
// is rendered text, not a transform, so it runs on the JS driver. Reduce motion shows the new value at once.
export function useAnimatedNumber(value: number, reduceMotion = false) {
  const v = useAnimatedValue(value);
  const [shown, setShown] = useState(value);
  useEffect(() => {
    const id = v.addListener(({ value: x }) => setShown(Math.round(x)));
    return () => v.removeListener(id);
  }, [v]);
  useEffect(() => {
    if (reduceMotion) {
      v.stopAnimation();
      v.setValue(value);
      return;
    }
    Animated.spring(v, { toValue: value, ...spring("pop"), useNativeDriver: false }).start();
    return () => v.stopAnimation();
  }, [value, reduceMotion, v]);
  return reduceMotion ? value : shown;
}

// A row's enter and exit inside a presence list. It springs in (`glide`) only when `enter` is set (the row was added after the
// first mount), and when `leaving` turns true it fades out on the exit curve and then calls `onGone`. A revived row (leaving
// back to false) springs back. Reduce motion keeps only the opacity.
export function usePresence(leaving: boolean, enter: boolean, reduceMotion: boolean, onGone: () => void) {
  const progress = useAnimatedValue(enter ? 0 : 1);
  const gone = useRef(onGone);
  useEffect(() => {
    gone.current = onGone;
  });
  useEffect(() => {
    if (leaving) exitTo(progress, 0, "glide", () => gone.current());
    else springTo(progress, 1, "glide");
    return () => progress.stopAnimation();
  }, [leaving, progress]);
  const dy = reduced("translate", reduceMotion) ? 0 : 8;
  return useMemo(
    () => ({ opacity: progress, transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [dy, 0] }) }] }),
    [progress, dy],
  );
}

// The rows to render for a feed that refreshes: each has `leaving` (still mounted while it exits) and `entering`. `remove(key)` drops a
// row once its exit ended (a row that came back meanwhile stays). The list is derived while rendering, so the first mount and a
// refresh with the same keys give back the same rows and animate nothing; a changed `resetKey` starts the list over the same way.
export function usePresenceList<T>(items: readonly T[], keyOf: (t: T) => string, resetKey = "") {
  const [state, setState] = useState<{ src: readonly T[]; reset: string; rows: PresenceEntry<T>[] }>(() => ({ src: items, reset: resetKey, rows: presenceMerge(null, items, keyOf) }));
  let rows = state.rows;
  if (state.src !== items || state.reset !== resetKey) {
    // A new `resetKey` (the user switched the filter) is a different list, not a feed change: it replaces the rows without motion.
    rows = presenceMerge(state.reset === resetKey ? state.rows : null, items, keyOf);
    setState({ src: items, reset: resetKey, rows });
  }
  const remove = useCallback((key: string) => setState((s) => ({ ...s, rows: s.rows.filter((e) => e.key !== key || !e.leaving) })), []);
  return { rows, remove };
}
