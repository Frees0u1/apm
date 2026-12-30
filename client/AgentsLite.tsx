// Agents › Lite (docs/design.md section 10): the Runs panel alone, with the task brief a row opens. It reads the runs feed,
// the runtime feed and the engine status, and the Runs sections on demand; it mounts no line query, no line push and no
// frame scheduler (those live in the Full flow body, client/AgentsTab.tsx).
import { ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { RefreshControl, View } from "react-native";
import type { RunRow } from "../shared/contracts";
import type { RunFilter } from "./screen-nav";
import { useAct } from "./act";
import { useMe, useRunsFeed, useRuntimeFeed } from "./Apm";
import { setLiteRetry } from "./agents-line";
import { AgentsTitleRow } from "./AgentsTitleRow";
import { mergeGates } from "./feed-gate";
import { useUi } from "./kit";
import { useUserRefresh } from "./refresh";
import { useShellFeeds } from "./RepoEngines";
import { runTitle } from "./run-ui";
import { RunSlotsPanel } from "./RunSlots";
import { rowBrief } from "./task-brief";
import { TaskBrief } from "./TaskBrief";
import { contentWidth, space } from "./tokens";
import { useRunsPaging } from "./useRunsPaging";
import { KeptMark } from "./KeptMark";
import { TAB } from "./tab-timings.ts";
import { useSharedSubTiming, useTabFirstContent } from "./useTabTiming";

const LITE_VIEW: readonly string[] = ["agents"];

type Props = { repo: string; openAgent?: (agentId: string) => void; openRun?: { run: string; nonce: number } | null; runsFilter?: { filter: RunFilter; nonce: number } | null; onConsumeRunsFilter?(): void; onConsumeOpenRun?(): void; modeSwitch: ReactNode; onSettings?(): void };

export function AgentsLite(p: Props) {
  const { c, compact } = useUi();
  const toast = useToast();
  const a = useAct(toast);
  const me = useMe(p.repo);
  const { status, gates } = useShellFeeds(p.repo);
  const [fedAtOpen] = useState(() => status !== null);
  const feed = useRunsFeed(p.repo);
  const runtime = useRuntimeFeed(p.repo);
  const [sheet, setSheet] = useState<RunRow | null>(null);
  // The Runs filter opens on Active, from the live feed alone. Attention and history read on demand.
  // A one-shot request starts on its filter instead.
  const { runsFilter, onConsumeRunsFilter } = p;
  const [filter, setFilter] = useState<RunFilter>(runsFilter?.filter ?? "active");
  const handledFilter = useRef<number>(0);
  useEffect(() => {
    if (!runsFilter || runsFilter.nonce === handledFilter.current) return;
    handledFilter.current = runsFilter.nonce;
    setFilter(runsFilter.filter);
    onConsumeRunsFilter?.();
  }, [runsFilter, onConsumeRunsFilter]);
  // The open-run request (a nonce) opens its run's sheet, then tells the parent it was consumed.
  const { live, attention, historyRows, historyLoading, historyKeptAt, more, retry } = useRunsPaging(p.repo, feed.data, filter, { request: p.openRun, onRow: setSheet, onConsume: p.onConsumeOpenRun });
  useEffect(() => { setLiteRetry(retry); return () => setLiteRetry(null); }, [retry]);
  // The first content is the runs panel with the engine status in it, or the error that replaces it.
  useSharedSubTiming("apm.engine.status", status !== null, gates.status.state === "failed", LITE_VIEW);
  useTabFirstContent((!!live && !!status?.panel) || mergeGates(feed.gate, gates.status)?.state === "failed", { label: TAB.lite, cached: fedAtOpen ? "apm.engine.status" : undefined });
  // A phone pull reads again the Runs section on screen (the feeds are live).
  const pull = useUserRefresh(() => { retry(); return Promise.resolve(); });
  return (
    <View style={{ flex: 1 }}>
      <AgentsTitleRow modeSwitch={p.modeSwitch} />
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: compact ? space[3] : space[6], paddingTop: space[2], paddingBottom: space[7] }}
        refreshControl={compact ? <RefreshControl refreshing={pull.refreshing} onRefresh={pull.start} tintColor={c.foregroundMuted} /> : undefined}>
        <View style={{ width: "100%", maxWidth: contentWidth.panel, alignSelf: "center", gap: compact ? space[4] : space[5] }}>
          <KeptMark at={attention.keptAt ?? historyKeptAt} inset={false} />
          <RunSlotsPanel data={live} status={status} gate={mergeGates(feed.gate, gates.status)} me={me} more={more} filter={filter} onFilter={setFilter}
            attention={{ ...attention, onRetry: retry }} history={{ rows: historyRows, loading: historyLoading, error: more.error, kept: historyKeptAt !== null, onRetry: retry }}
            onOpen={setSheet} openAgent={p.openAgent} onSettings={p.onSettings ?? (() => {})} />
        </View>
        <TaskBrief repo={p.repo} target={sheet ? rowBrief(sheet, runTitle(sheet)) : null} runtime={runtime.data?.entries ?? null} me={me} a={a} toast={toast} openAgent={p.openAgent} onClose={() => setSheet(null)} />
      </ScrollView>
    </View>
  );
}
