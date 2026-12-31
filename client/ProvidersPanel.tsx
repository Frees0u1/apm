import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Animated, Easing, Platform, Text, View } from "react-native";
import { machineProfileUse, machineProviderPause, type MachineFeed } from "../shared/contracts";
import { providerPauses, providerTiles } from "../shared/panel";
import { useAct } from "./act";
import { VendorMark } from "./Agents";
import { answered, MACHINE_SCOPE } from "./answered";
import { useT } from "./i18n";
import { PickRow, Press, Sheet, useUi } from "./kit";
import { machinePauseError, machineProfileError, machineProfileKind, providerControl, runningIndicatorLabel } from "./engine-text";
import { useAnimatedValue } from "./motion";
import { Title } from "./panel-kit";
import { QuotaMeters } from "./QuotaMeters";
import { TABULAR, optical, radius, space, type } from "./tokens";
import { useNow } from "./useNow";
import { vendorOf } from "./vendor-icons";

const useNativeDriver = Platform.OS !== "web";

// The running mark: an accent arc turns around a still accent dot. Reduced motion stops the arc.
function RunningMark({ color }: { color: string }) {
  const { reduceMotion } = useUi();
  const turn = useAnimatedValue(0);
  useEffect(() => {
    if (reduceMotion) { turn.stopAnimation(); turn.setValue(0); return; }
    turn.setValue(0);
    const loop = Animated.loop(Animated.timing(turn, { toValue: 1, duration: 1200, easing: Easing.linear, useNativeDriver, isInteraction: false }));
    loop.start();
    return () => loop.stop();
  }, [reduceMotion, turn]);
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: 16, height: 16, alignItems: "center", justifyContent: "center" }}>
      <Animated.View style={{ position: "absolute", width: 16, height: 16, borderRadius: radius.pill, borderWidth: 2, borderColor: "transparent", borderTopColor: color, borderRightColor: color, borderBottomColor: color, transform: [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) }] }} />
      <View style={{ width: 7, height: 7, borderRadius: radius.pill, backgroundColor: color }} />
    </View>
  );
}

export function ProvidersPanel({ feed }: { feed: MachineFeed }) {
  const { c, compact } = useUi();
  const t = useT();
  const toast = useToast();
  const a = useAct(toast);
  const pause = useRpc(machineProviderPause);
  const profileUse = useRpc(machineProfileUse);
  const now = useNow();
  const live = useMemo(() => providerPauses(feed.providers, null), [feed]);
  useSyncExternalStore(answered.subscribe, answered.version);
  useEffect(() => {
    answered.settlePauses(MACHINE_SCOPE, live);
  }, [live]);
  const [picking, setPicking] = useState(false);

  const profile = feed.profile.default;
  const profiles = feed.profile.profiles;
  const tiles = providerTiles(feed.providers, live, (name) =>
    answered.overlayProvider(MACHINE_SCOPE, { name, pause: live.get(name) ?? null }).pause);
  return (
    <View style={{ marginTop: space[3], gap: space[2] }}>
      <Title text={t("engine.providers.title")} count={String(tiles.length)} beside={machineProfileKind(profiles) === "text" ? (
        <Text style={{ ...type.body, color: c.foregroundMuted }}>{profile ?? t("engine.providers.noActiveProfile")}</Text>
      ) : (
        <Press accessibilityRole="button" accessibilityLabel={t("engine.providers.profileLinkA11y", { profile: profile ?? t("engine.providers.noActiveProfile") })}
          accessibilityState={{ disabled: !!a.busy }} disabled={!!a.busy}
          onPress={() => setPicking(true)} style={{ flexShrink: 1, minHeight: 44, justifyContent: "center", paddingHorizontal: space[1] }}>
          <Text numberOfLines={1} style={{ ...type.body, color: c.accent, textDecorationLine: "underline" }}>{profile ?? t("engine.providers.noActiveProfile")}</Text>
        </Press>
      )} />
      {tiles.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
          {tiles.map(({ key, block }) => {
            const control = providerControl(block, key, t, live.get(key.split(":")[0]));
            const inherited = control.target !== key;
            const vendor = vendorOf(key);
            const plan = block.quota?.plan;
            const runningCount = block.running.length;
            const runningLabel = runningIndicatorLabel(runningCount, t);
            return (
              <View key={key} style={{ flexBasis: compact ? 168 : 208, flexGrow: compact ? 1 : 0, flexShrink: 1, maxWidth: compact ? 179 : "100%", paddingHorizontal: space[2], paddingBottom: space[2], gap: space[1], backgroundColor: c.surface1, borderRadius: radius.panel }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space[1] }}>
                  <View style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1] }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space[1], maxWidth: "100%" }}>
                      {vendor ? <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"><VendorMark vendor={vendor} size={14} /></View> : null}
                      <Text style={{ ...type.title, fontWeight: "600", color: c.foreground, flexShrink: 1 }}>{key}</Text>
                    </View>
                    {plan ? (
                      <Text numberOfLines={1} style={{ ...type.caption, maxWidth: "100%", paddingHorizontal: space[1], paddingVertical: optical, borderRadius: radius.pill, backgroundColor: c.surface2, color: c.foregroundMuted }}>{plan}</Text>
                    ) : null}
                  </View>
                  <View accessibilityRole="radiogroup" accessibilityLabel={t("engine.providers.modeGroupA11y", { key })} style={{ flexDirection: "row", alignItems: "center", marginRight: -space[1] }}>
                    {(["auto", "off"] as const).map((mode) => {
                      const on = control.mode === mode;
                      // Auto lifts the person's pause (also the base pause a pool tile inherits); Off pauses this tile's own provider.
                      const target = mode === "off" ? key : control.target;
                      const fill = { auto: c.accent, off: c.foregroundMuted }[mode];
                      return (
                        <Press key={mode} accessibilityRole="radio" accessibilityState={{ checked: on, disabled: !!a.busy }}
                          accessibilityLabel={mode === "auto" ? control.autoLabel : control.offLabel} disabled={!!a.busy} dim={!on}
                          onPress={() => {
                            if (on) return;
                            // Auto lifts every pause the tile shows: its own, and the base's when both hold one.
                            const ids = (mode === "off" ? [target] : control.lift).map((k) => answered.pause(MACHINE_SCOPE, k, mode === "off"));
                            void a.act(`p:${target}`, async () => {
                              const r = await pause({ provider: target, pause: mode === "off", mode });
                              const err = machinePauseError(r, t);
                              if (err) throw err;
                              return {};
                            }, undefined, () => ids.forEach((id) => answered.drop(id)));
                          }}
                          style={{ minWidth: 44, minHeight: 44, justifyContent: "center", alignItems: "center" }}>
                          <View style={{ minWidth: 40, paddingHorizontal: space[1], paddingVertical: optical, borderRadius: radius.pill, alignItems: "center", backgroundColor: on ? fill : c.surface2 }}>
                            <Text numberOfLines={1} style={{ ...type.caption, fontWeight: on ? "600" : "400", color: on ? c.surface1 : c.foregroundMuted }}>{t(mode === "auto" ? "engine.providers.modeAuto" : "engine.providers.modeOff")}</Text>
                          </View>
                        </Press>
                      );
                    })}
                  </View>
                </View>
                <QuotaMeters provider={block} now={now} inheritedTarget={inherited ? control.target : undefined} />
                {runningLabel ? (
                  <View accessible accessibilityLabel={runningLabel} style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: space[1] }}>
                    <RunningMark color={c.accent} />
                    <Text style={{ ...type.caption, color: c.foregroundMuted, fontVariant: TABULAR }}>{runningCount}</Text>
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : <Text style={{ ...type.body, color: c.foregroundMuted }}>{t("engine.providers.empty")}</Text>}
      <Sheet title={t("engine.providers.title")} open={picking} onOpenChange={setPicking} contentContainerStyle={{ padding: space[2] }}>
        {profiles.map((name) => (
          <PickRow key={name} label={name} current={name === profile}
            a11y={t("engine.providers.profilePickA11y", { name })} disabled={!!a.busy}
            onPress={() => {
              setPicking(false);
              if (name === profile) return;
              void a.act(`profile:${name}`, async () => {
                const r = await profileUse({ name });
                const err = machineProfileError(feed.profile.legacy, r);
                if (err) throw err;
                return { message: r.message };
              });
            }} />
        ))}
      </Sheet>
    </View>
  );
}
