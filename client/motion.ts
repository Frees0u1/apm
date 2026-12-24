import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLatest } from "./useLatest";
import { AccessibilityInfo, Animated, AppState, Easing, Platform, type LayoutChangeEvent, type View } from "react-native";
import { EXIT_BEZIER, PRESS_SCALE, RIDER_DROP, RIDER_DROP_MS, ROBOT_CLOCK_MS, ROBOT_LOOPS, createClockRegistry, createTravels, VIEW_SHIFT, countPops, dropLeaving, settle, enterStart, exitMs, meterShouldAnimate, mergePresence, reduced, slideFrom, spring, staggerDelay, viewDirection, type Entry, type Feel, type RobotLoop, type Visibility } from "./motion-tokens";

export * from "./motion-tokens";

// Transform and opacity run on the native driver everywhere except web, where react-native-web has none.
const isWeb = Platform.OS === "web";
const useNativeDriver = !isWeb;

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
export const springTo = (v: Animated.Value, toValue: number, feel: Feel, done?: () => void) =>
  Animated.spring(v, { toValue, ...spring(feel), useNativeDriver }).start(done && (() => done()));
export const exitTo = (v: Animated.Value, toValue: number, feel: Feel, done?: () => void) =>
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

// A view that comes in when `viewKey` changes: opacity and a translateX from the side of the chosen tab (`flow`). The
// caller changes its view state first and renders the new view at once; this only animates what is already on screen.
// The first render does not animate. Reduce motion lands the view at once. Put `style` on the Animated.View around the views.
export function useViewEnter<T extends string>(viewKey: T, order: readonly T[], reduceMotion = false) {
  const progress = useAnimatedValue(1);
  const side = useAnimatedValue(0);
  const last = useRef<T>(viewKey);
  // A layout effect, so the new view never paints one frame at rest before it starts from its offset.
  useLayoutEffect(() => {
    const from = last.current;
    last.current = viewKey;
    if (from === viewKey) return;
    side.setValue(viewDirection(order, from, viewKey));
    if (reduceMotion) {
      progress.setValue(1);
      return;
    }
    progress.setValue(0);
    springTo(progress, 1, "flow");
  }, [viewKey, order, reduceMotion, progress, side]);
  return useMemo(() => ({
    opacity: progress.interpolate({ inputRange: [0, 1], outputRange: [0, 1], extrapolate: "clamp" }),
    transform: [{ translateX: Animated.multiply(progress.interpolate({ inputRange: [0, 1], outputRange: [VIEW_SHIFT, 0] }), side) }],
  }), [progress, side]);
}

// A badge that pops (scale from 1.2 back to 1 on `pop`) when its number changes while shown. Not on mount, not when it
// appears from or drops to 0, never under reduce motion (see countPops). Put the returned style on the badge.
export function useCountPop(value: number, reduceMotion = false) {
  const scale = useAnimatedValue(1);
  const prev = useRef<number | null>(null);
  useEffect(() => {
    const pops = countPops(prev.current, value, reduceMotion);
    prev.current = value;
    if (!pops) return;
    scale.setValue(1.2);
    springTo(scale, 1, "pop");
  }, [value, reduceMotion, scale]);
  return useMemo(() => ({ transform: [{ scale }] }), [scale]);
}

/* ---------- Board cards: where a card was, where it goes, and the cards a refresh adds or removes ---------- */

// Where a card was when a move started, kept by key until the card shows up in its new place (a Move-sheet move, a primary
// button, a rollback). x and y are window coordinates, missing when the card was off screen; dir is the move's direction.
const TRAVEL_SHIFT = 24; // px a card slides when it exits or enters in the move's direction
const cardViews = new Map<string, View>();
const travels = createTravels();

export function recordTravel(key: string, dir: number) {
  const t = travels.record(key, dir);
  cardViews.get(key)?.measureInWindow((x, y, w, h) => {
    if (w > 0 && h > 0) { t.x = x; t.y = y; }
  });
}
const peekTravel = (key: string) => travels.peek(key);

// The cards of one list with presence: cards a refresh removes stay (leaving) until `gone(key)`, cards it adds are fresh,
// and nothing animates on the first load (while `loading`, and for the update that brings the first data). A new `scope` (another column
// shown in the same list) starts the list over without any motion.
export function usePresence<T>(items: T[], keyOf: (t: T) => string, loading: boolean, scope = "") {
  const [loaded, setLoaded] = useState(!loading); // true once data was there before this render
  const [list, setList] = useState<Entry<T>[]>(() => mergePresence([], items, keyOf, false));
  const sig = items.map(keyOf).join("\0");
  const [seen, setSeen] = useState({ scope, sig });
  if (sig !== seen.sig || scope !== seen.scope) {
    setSeen({ scope, sig });
    setList(mergePresence(scope === seen.scope ? list : [], items, keyOf, loaded && scope === seen.scope));
  }
  if (loaded === loading) setLoaded(!loading);
  const latest = new Map(items.map((t) => [keyOf(t), t]));
  const shown = list.map((e) => (e.leaving ? e : { ...e, item: latest.get(e.key) ?? e.item }));
  const gone = useCallback((key: string) => setList((l) => dropLeaving(l, key)), []);
  const settled = useCallback((key: string) => setList((l) => settle(l, key)), []);
  return { shown, gone, settled };
}

// A list row's enter and exit, for rows from `usePresence`: a `fresh` row springs in (`glide`, rising 8 px) and reports `onSettled`;
// when `leaving` turns true it fades out on the exit curve and calls `onGone`; a row that comes back springs in again.
// Reduce motion keeps only the opacity. Put the returned style on an Animated.View around the row.
export function useRowMotion(o: { leaving: boolean; fresh: boolean; reduceMotion: boolean; onGone(): void; onSettled(): void }) {
  const { leaving, fresh, reduceMotion, onGone, onSettled } = o;
  const progress = useAnimatedValue(fresh ? 0 : 1);
  const latest = useLatest({ onGone, onSettled });
  useEffect(() => {
    if (fresh) latest.current.onSettled();
  }, [fresh, latest]);
  useEffect(() => {
    if (leaving) exitTo(progress, 0, "glide", () => latest.current.onGone());
    else springTo(progress, 1, "glide");
    return () => progress.stopAnimation();
  }, [leaving, progress, latest]);
  const dy = reduced("translate", reduceMotion) ? 0 : 8;
  return useMemo(
    () => ({ opacity: progress, transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [dy, 0] }) }] }),
    [progress, dy],
  );
}

// A robot on a crate (docs/design.md 10.7): a `fresh` one fades in and drops RIDER_DROP px onto the crate in RIDER_DROP_MS;
// when `leaving` turns true it fades out on the exit curve and calls `onGone`; one that comes back fades in again. Reduce
// motion keeps only the fade. Put the returned style on an Animated.View around the robot.
export function useRiderMotion(o: { leaving: boolean; fresh: boolean; reduceMotion: boolean; onGone(): void }) {
  const { leaving, fresh, reduceMotion, onGone } = o;
  const opacity = useAnimatedValue(fresh ? 0 : 1);
  const drop = useAnimatedValue(fresh ? 0 : 1);
  const latest = useLatest({ onGone });
  useEffect(() => {
    if (leaving) exitTo(opacity, 0, "glide", () => latest.current.onGone());
    else Animated.parallel([opacity, drop].map((v) => Animated.timing(v, { toValue: 1, duration: RIDER_DROP_MS, easing: Easing.out(Easing.cubic), useNativeDriver }))).start();
    return () => { opacity.stopAnimation(); drop.stopAnimation(); };
  }, [leaving, opacity, drop, latest]);
  const dy = reduced("translate", reduceMotion) ? 0 : -RIDER_DROP;
  return useMemo(
    () => ({ opacity, transform: [{ translateY: drop.interpolate({ inputRange: [0, 1], outputRange: [dy, 0] }) }] }),
    [opacity, drop, dy],
  );
}

// The robots' shared clocks (docs/design.md 10.7): one Animated.Value and one linear 0..1 loop per motion (bob, blink,
// pulse, spin) for every robot on the board, on the native driver off web. Each robot only interpolates the shared value
// with its own phase. Only its own loop drives a clock's value; the value goes back to 0 after the loop stops, never while
// it runs. The board is hidden while the web page is hidden (`visibilitychange`) or the app is not active (`AppState`).
const webDoc = () => (isWeb ? (globalThis as { document?: { visibilityState?: string; addEventListener(t: string, f: () => void): void; removeEventListener(t: string, f: () => void): void } }).document : undefined);
const boardVisibility: Visibility = {
  visible() {
    if (isWeb) return webDoc()?.visibilityState !== "hidden";
    return AppState.currentState !== "background" && AppState.currentState !== "inactive";
  },
  listen(on) {
    if (isWeb) {
      const doc = webDoc();
      if (!doc) return () => {};
      const fn = () => on(doc.visibilityState !== "hidden");
      doc.addEventListener("visibilitychange", fn);
      return () => doc.removeEventListener("visibilitychange", fn);
    }
    const sub = AppState.addEventListener("change", (s) => on(s !== "background" && s !== "inactive"));
    return () => sub.remove();
  },
};
const clockValues = Object.fromEntries(ROBOT_LOOPS.map((n) => [n, new Animated.Value(0)])) as Record<RobotLoop, Animated.Value>;
const clockLoops = new Map<RobotLoop, Animated.CompositeAnimation>();
// A clock is ambient, not an interaction: on web Animated.timing defaults `isInteraction` to true (no native driver), and
// a loop that never ends would hold InteractionManager.runAfterInteractions (a FlatList's next batch) for as long as any
// robot shows.
const robotClocks = createClockRegistry<RobotLoop>({
  start(name) {
    const loop = Animated.loop(Animated.timing(clockValues[name], { toValue: 1, duration: ROBOT_CLOCK_MS[name], easing: Easing.linear, useNativeDriver, isInteraction: false }));
    clockLoops.set(name, loop);
    loop.start();
  },
  stop(name) {
    clockLoops.get(name)?.stop();
    clockLoops.delete(name);
    clockValues[name].setValue(0);
  },
  visibility: boardVisibility,
});

// One shared robot clock: while `on`, this component subscribes to it (the first subscriber starts it, the last one stops
// it). The subscription changes only when `on` changes, so a render never restarts the loop. Returns the clock's 0..1 value.
export function useRobotClock(name: RobotLoop, on: boolean) {
  useEffect(() => (on ? robotClocks.subscribe(name) : undefined), [name, on]);
  return clockValues[name];
}

// Everything one card does: enter (from where it was, or from the move's direction, or a small rise), exit, and slide when
// the cards around it change places. Put `style` and `onLayout` on an Animated.View, and `ref` on the same view.
export function useCardMotion(o: { id: string; leaving: boolean; fresh: boolean; order: number; wide: boolean; reduceMotion: boolean; onGone(): void; onSettled(): void; onFly(on: boolean): void; layout: string; items: unknown; render: unknown }) {
  const { id, leaving, fresh, order, wide, reduceMotion, onGone, onSettled, onFly, layout, items, render } = o;
  const opacity = useAnimatedValue(fresh ? 0 : 1);
  const dx = useAnimatedValue(0);
  const dy = useAnimatedValue(0);
  const node = useRef<View | null>(null);
  const ref = useCallback((n: View | null) => { node.current = n; }, []);
  const lastY = useRef<number | null>(null);
  const mounted = useRef(false);
  const leavingNow = useRef(leaving); // read by the entry timers, which may fire after the card started to leave
  const flew = useRef(false);
  // While a card travels between columns it is raised above the cards it crosses (and its column, through onFly).
  const [flying, setFlying] = useState(false);
  const fly = useCallback((on: boolean) => {
    if (flew.current === on) return;
    flew.current = on;
    setFlying(on);
    onFly(on);
  }, [onFly]);
  const noTranslate = reduced("translate", reduceMotion);

  useEffect(() => {
    const view = node.current;
    if (view) cardViews.set(id, view);
    return () => { if (cardViews.get(id) === view) cardViews.delete(id); };
  }, [id]);

  useEffect(() => { leavingNow.current = leaving; }, [leaving]);
  useEffect(() => () => { if (flew.current) onFly(false); }, []); // eslint-disable-line react-hooks/exhaustive-deps -- unmount only

  // Enter: a fresh card shows from the spot it left on the wide board; otherwise it fades in from the move's direction.
  useEffect(() => {
    if (!fresh) return;
    let done = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const reveal = (fromX: number, fromY: number, instant: boolean) => {
      if (done) return;
      done = true;
      onSettled();
      if (leavingNow.current) return; // a card that started to leave during its stagger delay keeps its exit
      const travels = instant && !noTranslate && (fromX !== 0 || fromY !== 0);
      if (!noTranslate) { dx.setValue(fromX); dy.setValue(fromY); }
      if (instant) opacity.setValue(1); else springTo(opacity, 1, "glide");
      if (travels) fly(true);
      springTo(dx, 0, "glide");
      springTo(dy, 0, "glide", travels ? () => fly(false) : undefined);
    };
    const t = peekTravel(id);
    const start = () => {
      const view = node.current;
      if (t && wide && t.x !== undefined && t.y !== undefined && view) {
        // The card is already in its new place; it is drawn at its old one and travels back.
        view.measureInWindow((x, y) => reveal(t.x! - x, t.y! - y, true));
        timers.push(setTimeout(() => reveal(0, 0, false), 150)); // never leave a card hidden
      } else reveal(t ? -t.dir * TRAVEL_SHIFT : 0, t ? 0 : 8, false);
    };
    timers.push(setTimeout(start, t ? 0 : staggerDelay(order)));
    return () => timers.forEach(clearTimeout);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- the entry plays once, on mount

  // Exit, and the way back when the card returns before the exit ends.
  useEffect(() => {
    if (!mounted.current) { mounted.current = true; if (!leaving) return; }
    if (leaving) {
      const t = peekTravel(id);
      if (wide && t && t.x !== undefined) { onGone(); return; } // the card travels in its target column; no ghost behind it
      Animated.parallel([
        Animated.timing(opacity, { toValue: 0, duration: exitMs("glide"), easing: Easing.bezier(...EXIT_BEZIER), useNativeDriver }),
        Animated.timing(dx, { toValue: noTranslate ? 0 : (t?.dir ?? 0) * TRAVEL_SHIFT, duration: exitMs("glide"), easing: Easing.bezier(...EXIT_BEZIER), useNativeDriver }),
      ]).start(({ finished }) => finished && onGone());
      return () => { opacity.stopAnimation(); dx.stopAnimation(); };
    }
    springTo(opacity, 1, "glide");
    springTo(dx, 0, "glide");
  }, [leaving]); // eslint-disable-line react-hooks/exhaustive-deps -- reacts to the card starting or stopping to leave

  // Slide: when a neighbour opens or closes a gap, the card is drawn where it was and springs to its new place.
  const slide = useCallback((y: number) => {
    const was = lastY.current;
    lastY.current = y;
    if (was === null || was === y || noTranslate) return;
    dy.stopAnimation((cur) => {
      dy.setValue(slideFrom(cur, was, y));
      springTo(dy, 0, "glide");
    });
  }, [dy, noTranslate]);
  // Native fires onLayout when a view only moves. react-native-web does not (its ResizeObserver fires on size changes), so
  // on web the card reads its own offsetTop whenever the list's `layout` token changes: a card or the slot above it comes
  // or goes, or the items change.
  const onLayout = useCallback((e: LayoutChangeEvent) => { if (!isWeb) slide(e.nativeEvent.layout.y); }, [slide]);
  useLayoutEffect(() => {
    if (!isWeb) return;
    const top = (node.current as unknown as { offsetTop?: number } | null)?.offsetTop;
    if (typeof top === "number") slide(top);
  }, [slide, layout, items, render]); // these change when the list may have moved this card (`render` is new on each parent render, so a card above that changes height is covered); on web nothing else reports a move

  const style = useMemo(() => ({ opacity, zIndex: flying ? 30 : 0, transform: [{ translateX: dx }, { translateY: dy }] }), [opacity, dx, dy, flying]);
  return { bind: ref, onLayout, style };
}

// Scroll a ScrollView horizontally to `x` on `flow`: one spring whose value drives scrollTo. Reduce motion lands at once.
// `notify(x)` goes in the view's onScroll: an offset the spring did not write (the user scrolled meanwhile) stops it, so
// the user's scroll is never pulled back onto the spring's path.
export function useFlowScroll(reduceMotion: boolean) {
  const pos = useAnimatedValue(0);
  const stopRef = useRef<(() => void) | null>(null);
  const written = useRef<{ t: number; v: number }[]>([]);
  const scrollTo = useCallback((view: { scrollTo(o: { x: number; animated: boolean }): void } | null, x: number, from: number) => {
    if (!view) return;
    stopRef.current?.();
    if (reduceMotion) { view.scrollTo({ x, animated: false }); return; }
    pos.setValue(from);
    written.current = [];
    const id = pos.addListener(({ value }) => {
      written.current = [...written.current.filter((w) => Date.now() - w.t < 250), { t: Date.now(), v: value }];
      view.scrollTo({ x: value, animated: false });
    });
    const stop = () => { pos.stopAnimation(); pos.removeListener(id); if (stopRef.current === stop) stopRef.current = null; };
    stopRef.current = stop;
    // Animated.spring on the JS driver: scrollTo needs every frame on the JS thread.
    Animated.spring(pos, { toValue: x, ...spring("flow"), useNativeDriver: false }).start(() => stop());
  }, [pos, reduceMotion]);
  // A spring still running at unmount would keep calling scrollTo on a view that is gone.
  useEffect(() => () => { stopRef.current?.(); }, []);
  const notify = useCallback((x: number) => {
    if (stopRef.current && !written.current.some((w) => Math.abs(w.v - x) <= 2)) stopRef.current();
  }, []);
  return { scrollTo, notify };
}
