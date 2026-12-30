import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { Animated, Easing, Platform, Text, View } from "react-native";
import { providerPause, type RepoEngineSnapshot } from "../shared/contracts";
import { providerPauses, providerTiles } from "../shared/panel";
import { useAct } from "./act";
import { VendorMark } from "./Agents";
import { answered } from "./answered";
import { mergeGates } from "./feed-gate";
import { FeedGate } from "./FeedGate";
import { useT } from "./i18n";
import { Press, Skeleton, useUi } from "./kit";
import { runningIndicatorLabel } from "./engine-text";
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

export function ProvidersPanel({ snapshot, repo, onOpenProfile }: { snapshot?: RepoEngineSnapshot; repo: string; onOpenProfile(repo: string): void }) {
  const { c, compact } = useUi();
  const t = useT();
  const a = useAct(useToast());
  const pause = useRpc(providerPause);
  const now = useNow();
  const panel = snapshot?.status?.panel;
  const entries = snapshot?.runtimeError ? null : snapshot?.runtime ?? null;
  const live = useMemo(() => panel && providerPauses(panel.providers, entries), [panel, entries]);
  useSyncExternalStore(answered.subscribe, answered.version);
  useEffect(() => {
    if (live && entries) answered.settlePauses(repo, live);
  }, [repo, entries, live]);
  if (!panel || !live) {
    // The tiles wait on the status and the runtime feeds; one that failed or stalled shows its error with Retry.
    const gate = mergeGates(snapshot?.feeds?.status, snapshot?.feeds?.runtime);
    if (snapshot?.status && gate?.state !== "failed") return null;
    return <View style={{ gap: space[2] }}><Title text={t("engine.providers.title")} /><FeedGate gate={gate} what={t("engine.providers.what")} skeleton={<Skeleton h={96} r={radius.panel} />} /></View>;
  }

  const profile = panel.profile.name;
  const tiles = providerTiles(panel.providers, live, (name) =>
    answered.overlayProvider(repo, { name, pause: live.get(name) ?? null }).pause);
  return (
    <View style={{ marginTop: space[3], gap: space[2] }}>
      <Title text={t("engine.providers.title")} count={String(tiles.length)} beside={profile === null ? (
        <Text style={{ ...type.body, color: c.foregroundMuted }}>{t("engine.providers.noActiveProfile")}</Text>
      ) : (
        <Press accessibilityRole="link" accessibilityLabel={t("engine.providers.profileLinkA11y", { profile })}
          onPress={() => onOpenProfile(repo)} style={{ flexShrink: 1, minHeight: 44, justifyContent: "center", paddingHorizontal: space[1] }}>
          <Text numberOfLines={1} style={{ ...type.body, color: c.accent, textDecorationLine: "underline" }}>{profile}</Text>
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
                      const id = answered.pause(repo, target, checked);
                      void a.act(`p:${target}`, () => pause({ repo, provider: target, pause: checked }), undefined, () => answered.drop(id));
                    }}
                    style={{ width: 44, height: 44, marginRight: -space[2], paddingRight: space[2], alignItems: "flex-end", justifyContent: "center" }}>
                    <View style={{ width: 28, height: 16, paddingHorizontal: optical, borderRadius: radius.pill, backgroundColor: checked ? c.accent : c.foregroundMuted, justifyContent: "center", alignItems: checked ? "flex-end" : "flex-start" }}>
                      <View style={{ width: 12, height: 12, borderRadius: radius.pill, backgroundColor: c.surface1 }} />
                    </View>
                  </Press>
                </View>
                <QuotaMeters repo={repo} provider={block} now={now} inheritedTarget={inherited ? target : undefined} />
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
    </View>
  );
}
