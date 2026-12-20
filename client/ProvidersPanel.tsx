import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { providerPause, providerWord, type RepoEngineSnapshot } from "../shared/contracts";
import { providerPauses, providerTiles } from "../shared/panel";
import { useAct } from "./act";
import { answered } from "./answered";
import { providerMeta } from "./engine-text";
import { Press, Skeleton, useUi } from "./kit";
import { Title } from "./panel-kit";
import { QuotaMeters } from "./QuotaMeters";
import { radius, space, type } from "./tokens";
import { useNow } from "./useNow";

export function ProvidersPanel({ snapshot, repo }: { snapshot?: RepoEngineSnapshot; repo: string }) {
  const { c, compact } = useUi();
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
  if (!panel || !live) return snapshot?.status ? null : <View style={{ gap: space[2] }}><Title text="Providers" /><Skeleton h={96} r={radius.panel} /></View>;

  const tiles = providerTiles(panel.providers, live, (name) =>
    answered.overlayProvider(repo, { name, pause: live.get(name) ?? null }).pause);
  return (
    <View style={{ marginTop: space[3], gap: space[2] }}>
      <Title text="Providers" count={tiles.length} />
      {tiles.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
          {tiles.map(({ key, block }) => {
            const target = block.pause?.provider ?? key;
            const inherited = target !== key;
            const checked = !block.pause;
            const verb = checked ? "Pause" : "Resume";
            const word = providerWord(block);
            const state = inherited ? `${word.text} (${target})` : word.text;
            const meta = providerMeta(block, now);
            return (
              <View key={key} style={{ flexBasis: compact ? 168 : 208, flexGrow: compact ? 1 : 0, flexShrink: 1, maxWidth: compact ? 179 : "100%", paddingHorizontal: space[2], paddingBottom: space[2], gap: space[1], backgroundColor: c.surface1, borderRadius: radius.panel }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space[1] }}>
                  <Text style={{ ...type.title, fontWeight: "600", color: c.foreground, flexShrink: 1 }}>{key}</Text>
                  <Press accessibilityRole="switch" accessibilityState={{ checked, disabled: !!a.busy }}
                    accessibilityLabel={inherited ? `Resume ${target} for ${key}` : `${verb} ${key}`} disabled={!!a.busy}
                    onPress={() => {
                      const id = answered.pause(repo, target, checked);
                      void a.act(`p:${target}`, () => pause({ repo, provider: target, pause: checked }), undefined, () => answered.drop(id));
                    }}
                    style={{ width: 44, height: 44, alignItems: "flex-end", justifyContent: "center" }}>
                    <View style={{ width: 36, height: 24, padding: space[1], borderRadius: radius.pill, backgroundColor: checked ? c.accent : c.foregroundMuted, justifyContent: "center", alignItems: checked ? "flex-end" : "flex-start" }}>
                      <View style={{ width: 16, height: 16, borderRadius: radius.pill, backgroundColor: c.surface1 }} />
                    </View>
                  </Press>
                </View>
                <QuotaMeters provider={block} now={now} />
                {word.text !== "allowed" || meta || block.quota?.plan ? (
                  <Text style={{ ...type.meta, color: word.tone === "warning" ? c.statusWarning : c.foregroundMuted }}>
                    {[word.text !== "allowed" ? state : null, block.quota?.plan, meta].filter(Boolean).join(" · ")}
                  </Text>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : <Text style={{ ...type.body, color: c.foregroundMuted }}>No provider in the active profile.</Text>}
    </View>
  );
}
