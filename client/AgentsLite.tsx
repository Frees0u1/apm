// Agents › Lite (docs/design.md section 10): the Runs panel alone, with the task brief a row opens. It reads the runs feed,
// the runtime feed and the engine status, and the Runs sections on demand; it mounts no line query, no line push and no
// frame scheduler (those live in the Full flow body, client/AgentsTab.tsx).
import { ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, type ReactNode } from "react";
import { RefreshControl, Text, View } from "react-native";
import type { RunFilter, RunRow } from "../shared/contracts";
import { useAct } from "./act";
import { useEngineStatus, useMe, useRunsFeed, useRuntimeFeed } from "./Apm";
import { setLiteRetry } from "./agents-line";
import { useUi } from "./kit";
import { useUserRefresh } from "./refresh";
import { runTitle } from "./run-ui";
import { RunSlotsPanel } from "./RunSlots";
import { rowBrief } from "./task-brief";
import { TaskBrief } from "./TaskBrief";
import { space, type } from "./tokens";
import { useRunsPaging } from "./useRunsPaging";

type Props = { repo: string; openAgent?: (agentId: string) => void; openRun?: { run: string; nonce: number } | null; onConsumeOpenRun?(): void; modeSwitch: ReactNode; onSettings?(): void };

export function AgentsLite(p: Props) {
  const { c, compact } = useUi();
  const toast = useToast();
  const a = useAct(toast);
  const me = useMe();
  const status = useEngineStatus(p.repo);
  const feed = useRunsFeed(p.repo);
  const runtime = useRuntimeFeed(p.repo);
  const [sheet, setSheet] = useState<RunRow | null>(null);
  // The Runs filter opens on Active, from the live feed alone. Attention and history read on demand.
  const [filter, setFilter] = useState<RunFilter>("active");
  // The open-run request (a nonce) opens its run's sheet, then tells the parent it was consumed.
  const { live, openedNonce, attention, historyRows, historyLoading, more, retry } = useRunsPaging(p.repo, feed.data, filter, p.openRun, setSheet);
  useEffect(() => {
    if (p.openRun && p.openRun.nonce === openedNonce) p.onConsumeOpenRun?.();
  }, [p.openRun, openedNonce, p.onConsumeOpenRun]); // eslint-disable-line react-hooks/exhaustive-deps -- p itself changes every render; its used fields are listed
  useEffect(() => { setLiteRetry(retry); return () => setLiteRetry(null); });
  // A phone pull reads again the Runs section on screen (the feeds are live).
  const pull = useUserRefresh(() => { retry(); return Promise.resolve(); });
  return (
    <View style={{ flex: 1 }}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: compact ? space[3] : space[6], paddingTop: space[2], paddingBottom: space[7] }}
        refreshControl={compact ? <RefreshControl refreshing={pull.refreshing} onRefresh={pull.start} tintColor={c.foregroundMuted} /> : undefined}>
        <View style={{ width: "100%", maxWidth: 1120, alignSelf: "center", gap: compact ? space[4] : space[5] }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], minHeight: compact ? 36 : 44 }}>
            <Text accessibilityRole="header" style={{ fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: "700", color: c.foreground }}>Agents</Text>
            <View style={{ flex: 1 }} />
            <View style={{ width: compact ? 140 : 176 }}>{p.modeSwitch}</View>
          </View>
          <RunSlotsPanel data={live} status={status.data} me={me} more={more} filter={filter} onFilter={setFilter}
            attention={{ ...attention, onRetry: retry }} history={{ rows: historyRows, loading: historyLoading, error: more.error, onRetry: retry }}
            onOpen={setSheet} openAgent={p.openAgent} onSettings={p.onSettings ?? (() => {})} />
        </View>
        <TaskBrief repo={p.repo} target={sheet ? rowBrief(sheet, runTitle(sheet)) : null} runtime={runtime.data?.entries ?? null} me={me} a={a} toast={toast} openAgent={p.openAgent} onClose={() => setSheet(null)} />
      </ScrollView>
    </View>
  );
}
