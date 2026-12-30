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
import { machinePauseError, machineProfileError, machineProfileKind, runningIndicatorLabel } from "./engine-text";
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
            const target = block.pause?.provider ?? key;
            const inherited = target !== key;
            const checked = !block.pause;
            const verb = t(checked ? "common.pause" : "common.resume");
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
                  <Press accessibilityRole="switch" accessibilityState={{ checked, disabled: !!a.busy }}
                    accessibilityLabel={inherited ? t("engine.providers.resumeInheritedA11y", { target, key }) : t("engine.providers.toggleA11y", { verb, key })} disabled={!!a.busy}
                    onPress={() => {
                      const id = answered.pause(MACHINE_SCOPE, target, checked);
                      void a.act(`p:${target}`, async () => {
                        const r = await pause({ provider: target, pause: checked });
                        const err = machinePauseError(r, t);
                        if (err) throw err;
                        return {};
                      }, undefined, () => answered.drop(id));
                    }}
                    style={{ width: 44, height: 44, marginRight: -space[2], paddingRight: space[2], alignItems: "flex-end", justifyContent: "center" }}>
                    <View style={{ width: 28, height: 16, paddingHorizontal: optical, borderRadius: radius.pill, backgroundColor: checked ? c.accent : c.foregroundMuted, justifyContent: "center", alignItems: checked ? "flex-end" : "flex-start" }}>
                      <View style={{ width: 12, height: 12, borderRadius: radius.pill, backgroundColor: c.surface1 }} />
                    </View>
                  </Press>
                </View>
                <QuotaMeters provider={block} now={now} inheritedTarget={inherited ? target : undefined} />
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
