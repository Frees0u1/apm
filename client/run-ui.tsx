// How a run looks in every panel: the state pill, the avatar, the presence animation and the run's title and age. A leaf module.
import { Icon } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { Animated, Text, View } from "react-native";
import { age, runAvatarState, runLabel, runPill, type RunRow } from "../shared/contracts";
import { useT, type Translator } from "./i18n";
import { isAgentRole, providerOf } from "../shared/agents";
import { ProviderAvatar } from "./Agents";
import { useT } from "./i18n";
import { useUi } from "./kit";
import { exitMs, useAnimatedValue, useRowMotion } from "./motion";
import { cachedTone, stateFamily } from "./tint";
import { avatar, radius, space, type } from "./tokens";

// The run state pill: word plus icon; waiting and running take client/tint.ts families. The frame keeps its place when the state
// changes: its tone eases to the new one and the old text and icon cross-fade into the new (instant under reduce motion). The
// accessible label names the new state at once.
type PillLook = { word: string; icon: string; fg: string; dot: string; border: string; bg: string };
function usePillLook(state: string, run?: RunRow | null): PillLook {
  const { c, base } = useUi();
  const tr = useT();
  const pill = runPill(state, run, tr);
  const tone = pill.family ? cachedTone(base, stateFamily(pill.family)) : null;
  const fg = pill.outline ? c[pill.outline] : tone ? c.foreground : c.foregroundMuted;
  return { word: pill.word, icon: pill.icon, fg, dot: tone ? tone.dot : fg, border: pill.outline ? c[pill.outline] : tone ? tone.border : "transparent", bg: tone ? tone.chip : pill.outline ? c.surface0 : c.surface2 };
}
const pillSame = (a: PillLook, b: PillLook) => a.word === b.word && a.icon === b.icon && a.fg === b.fg && a.dot === b.dot && a.border === b.border && a.bg === b.bg;
function PillContent({ look }: { look: PillLook }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
      <Icon name={look.icon} size={12} color={look.dot} />
      <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: look.fg }}>{look.word}</Text>
    </View>
  );
}
export function StatePill({ state, run }: { state: string; run?: RunRow | null }) {
  const { reduceMotion } = useUi();
  const look = usePillLook(state, run);
  const [shown, setShown] = useState<{ cur: PillLook; prev: PillLook | null }>({ cur: look, prev: null });
  const t = useT();
  const fade = useAnimatedValue(1);
  if (!pillSame(shown.cur, look)) setShown({ cur: look, prev: reduceMotion ? null : shown.cur });
  const moving = shown.prev !== null;
  useLayoutEffect(() => {
    if (!moving) return;
    fade.setValue(0); // before paint, so the new state never shows at full opacity for a frame
    Animated.timing(fade, { toValue: 1, duration: exitMs("glide"), useNativeDriver: false }).start(({ finished }) => finished && setShown((s) => ({ ...s, prev: null })));
    return () => fade.stopAnimation();
  }, [shown.cur, moving, fade]);
  const { cur, prev } = shown;
  const from = prev ?? cur;
  return (
    <Animated.View accessible accessibilityLabel={t("shell.stateA11y", { state: look.word })} style={{ alignSelf: "flex-start", height: 24, paddingHorizontal: space[2], borderRadius: radius.control - space[1], borderWidth: 1, justifyContent: "center",
      borderColor: fade.interpolate({ inputRange: [0, 1], outputRange: [from.border, cur.border] }), backgroundColor: fade.interpolate({ inputRange: [0, 1], outputRange: [from.bg, cur.bg] }) }}>
      <View>
        <Animated.View style={{ opacity: prev ? fade : 1 }}><PillContent look={cur} /></Animated.View>
        {prev ? (
          // The old copy is hidden from assistive tech. A zero-height twin keeps the frame as wide as the wider word while it fades, so it stays in place.
          <>
            <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none" style={{ height: 0, overflow: "hidden" }}><PillContent look={prev} /></View>
            <Animated.View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none"
              style={{ position: "absolute", left: 0, top: 0, opacity: fade.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }) }}><PillContent look={prev} /></Animated.View>
          </>
        ) : null}
      </View>
    </Animated.View>
  );
}

// The run's provider as the shared avatar (2.6), the robot in the provider's color: no role badge (the row title has the
// role), no outline of its own; the state pill names the state, the robot shows it with its lamp, its eyes and its bob.
export function RunAvatar({ r }: { r: RunRow }) {
  return (
    <View style={{ margin: space[1] }}>
      <ProviderAvatar provider={providerOf(r.provider)} role={isAgentRole(r.role) ? r.role : "implementer"} state={runAvatarState(r)} size={avatar.md} phaseKey={r.run} />
    </View>
  );
}

export const runTitle = (r: RunRow) => runLabel(r.ref, r.role, " · ");
export const runAge = (r: RunRow, now: number, t: Translator) => age(r.times.started ?? r.times.admitted ?? null, now, t);

// One run row inside the presence list: it glides in when the feed adds the run and fades out on the exit curve when the feed
// drops it; a leaving row cannot be pressed.
export function RunPresence({ leaving, fresh, onGone, onSettled, children }: { leaving: boolean; fresh: boolean; onGone(): void; onSettled(): void; children: ReactNode }) {
  const { reduceMotion } = useUi();
  const style = useRowMotion({ leaving, fresh, reduceMotion, onGone, onSettled });
  return <Animated.View pointerEvents={leaving ? "none" : "auto"} accessibilityElementsHidden={leaving} style={style}>{children}</Animated.View>;
}
