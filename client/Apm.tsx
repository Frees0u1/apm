// The APM view (the Status page, docs/design.md section 9). The engine panel is in EnginePanel.tsx, the task brief a Runs
// row opens in TaskBrief.tsx, the side panels in ApmSide.tsx; its configuration page is in ApmSettings.tsx. Every read is a
// subscription the server pushes (server/apm.ts); every write is an RPC that answers with what the CLI said.
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { ScrollView, useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { RefreshControl, View } from "react-native";
import { ignore } from "../shared/ignore.mjs";
import {
  engineStatus, inbox, runsFeed, runtimeFeed, supervisorBindClaim, supervisorStart, whoami,
  type EngineStatus, type Inbox, type QueuedJob, type RepoEngineSnapshot, type RunFilter, type RunRow, type RuntimeEntry,
} from "../shared/contracts";
import { useAct, type Act } from "./act";
import { SupervisorSays } from "./ApmFeeds";
import { RecentActivity, Runtime } from "./ApmSide";
import { EngineBanners } from "./EngineBanners";
import { EnginePanel } from "./EnginePanel";
import { Banner, msg, useUi } from "./kit";
import { refreshApm, useUserRefresh } from "./refresh";
import { runTitle } from "./run-ui";
import { rowBrief } from "./task-brief";
import { TaskBrief } from "./TaskBrief";
import { RunSlotsPanel } from "./RunSlots";
import { space } from "./tokens";
import { useRunsPaging } from "./useRunsPaging";

/* ---------- Data ---------- */

// The latest event of a subscription, with its connection state. A new repository starts empty.
function useFeed<T>(sub: Parameters<typeof useSubscription>[0], repo: string) {
  const [data, setData] = useState<{ repo: string; value: T } | null>(null);
  const state = useSubscription(sub, { repo }, (e) => setData({ repo, value: e as T }));
  return { data: data?.repo === repo ? data.value : null, state };
}
export const useEngineStatus = (repo: string) => useFeed<EngineStatus>(engineStatus as never, repo);
// The shell's part: the status (Supervisor outbox) and the inbox (For you badge).
export function useShellEngine(repo: string): Pick<RepoEngineSnapshot, "status" | "inbox" | "inboxError"> {
  const status = useEngineStatus(repo);
  const box = useFeed<Inbox>(inbox as never, repo);
  return {
    status: status.data,
    inbox: box.data,
    inboxError: !box.data && box.state.status === "error" ? msg(box.state.error) : null,
  };
}
// The part that For you, Tasks and Agents open: the live runs, the queued jobs and the runtime holds.
export function useTabEngine(repo: string): Pick<RepoEngineSnapshot, "runs" | "queued" | "runtime" | "runtimeError"> {
  const runs = useFeed<{ runs: RunRow[]; queued?: QueuedJob[]; error: string | null }>(runsFeed as never, repo);
  const runtime = useFeed<{ entries: RuntimeEntry[]; error: string | null }>(runtimeFeed as never, repo);
  return {
    runs: runs.data?.runs ?? null, queued: runs.data?.queued ?? null,
    runtime: runtime.data?.entries ?? null,
    runtimeError: runtime.data?.error ?? null,
  };
}
export function useRepoEngineSnapshot(repo: string): RepoEngineSnapshot {
  return { ...useShellEngine(repo), ...useTabEngine(repo) };
}

// The maintainer's gh login, so a run they started reads "started by you".
export function useMe(): string | null {
  const fetch = useRpc(whoami);
  const [me, setMe] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetch({}).then((r) => live && setMe(r.user)).catch((e) => ignore("the signed-in name is only a label; the view works without it", e));
    return () => { live = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- run once on mount; the rpc function is new every render
  return me;
}

/* ---------- The APM view (9.2) ---------- */

// The repository comes from the Board title (docs/design.md 2.1): this view has no picker of its own.
export function ApmView(p: { repo: string; onSettings(repo: string): void; openAgent?: (agentId: string) => void; openRun?: { run: string; nonce: number } | null; onConsumeOpenRun?(): void }) {
  const toast = useToast();
  return (
    <View style={{ flex: 1 }}>
      <StatusTab key={p.repo} repo={p.repo} toast={toast} openAgent={p.openAgent} onSettings={() => p.onSettings(p.repo)} openRun={p.openRun} onConsumeOpenRun={p.onConsumeOpenRun} />
    </View>
  );
}

/* ---------- Status tab (9.3) ---------- */

function StatusTab(p: { repo: string; toast: ToastApi; openAgent?: (agentId: string) => void; onSettings(): void; openRun?: { run: string; nonce: number } | null; onConsumeOpenRun?(): void }) {
  const { c, compact } = useUi();
  const qc = useQueryClient();
  const status = useEngineStatus(p.repo);
  const feed = useFeed<{ runs: RunRow[]; runsMore: number; runsCursor: string | null; error: string | null }>(runsFeed as never, p.repo);
  const runtime = useFeed<{ entries: RuntimeEntry[]; error: string | null }>(runtimeFeed as never, p.repo);
  const a = useAct(p.toast);
  const startSupervisor = useRpc(supervisorStart);
  const bindClaim = useRpc(supervisorBindClaim);
  const [sheet, setSheet] = useState<RunRow | null>(null);
  // The Runs filter APM opens on: Active, from the live feed alone. Attention and history read on demand.
  const [filter, setFilter] = useState<RunFilter>("active");
  // The open-run request (a nonce) opens its run's sheet, then tells the parent it was consumed.
  const { live, all, openedNonce, attention, historyRows, historyLoading, more, retry } = useRunsPaging(p.repo, feed.data, filter, p.openRun, setSheet);
  useEffect(() => {
    if (p.openRun && p.openRun.nonce === openedNonce) p.onConsumeOpenRun?.();
  }, [p.openRun, openedNonce, p.onConsumeOpenRun]); // eslint-disable-line react-hooks/exhaustive-deps -- p itself changes every render; its used fields are listed
  // A phone pull reads again what the view pulls (the feeds are live): the Runs sections and the Recent activity query.
  const pull = useUserRefresh(() => { retry(); return refreshApm(qc); });
  const me = useMe();
  const lost = status.state.status === "error" && !status.data;
  const runsPanel = (
    <RunSlotsPanel data={live} status={status.data} me={me} more={more} filter={filter} onFilter={setFilter}
      attention={{ ...attention, onRetry: retry }} history={{ rows: historyRows, loading: historyLoading, error: more.error, onRetry: retry }}
      onOpen={setSheet} openAgent={p.openAgent} onSettings={p.onSettings} />
  );
  const engine = <EnginePanel repo={p.repo} data={status.data} runs={all} a={a} openAgent={p.openAgent} onSettings={p.onSettings} />;
  const side = <SidePanels repo={p.repo} status={status.data} runtime={runtime.data} a={a} />;
  const gap = compact ? space[4] : space[5];
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: compact ? space[3] : space[6], paddingTop: space[2], paddingBottom: space[7] }}
      refreshControl={compact ? <RefreshControl refreshing={pull.refreshing} onRefresh={pull.start} tintColor={c.foregroundMuted} /> : undefined}>
      <View style={{ width: "100%", maxWidth: 1120, alignSelf: "center", gap }}>
        {lost ? <Banner text={`Couldn't read the APM status: ${msg(status.state.status === "error" ? status.state.error : "")}`} /> : null}
        <EngineBanners data={status.data} a={a} repo={p.repo} onCreateSupervisor={() => startSupervisor({ repo: p.repo })} onBindClaim={() => bindClaim({ repo: p.repo })} />
        {compact ? <View style={{ gap }}>{engine}{runsPanel}{side}</View> : (
          <View style={{ flexDirection: "row", gap: space[5], alignItems: "flex-start" }}>
            <View style={{ flex: 1, gap, minWidth: 0 }}>{runsPanel}</View>
            <View style={{ width: 340, gap, flexShrink: 0 }}>{engine}{side}</View>
          </View>
        )}
      </View>
      <TaskBrief repo={p.repo} target={sheet ? rowBrief(sheet, runTitle(sheet)) : null} runtime={runtime.data?.entries ?? null} me={me} a={a} toast={p.toast} openAgent={p.openAgent} onClose={() => setSheet(null)} />
    </ScrollView>
  );
}

function SidePanels({ repo, status, runtime, a }: { repo: string; status: EngineStatus | null; runtime: { entries: RuntimeEntry[]; error: string | null } | null; a: Act }) {
  return (
    <>
      <Runtime repo={repo} entries={runtime?.entries ?? null} error={runtime?.error ?? null} a={a} />
      <SupervisorSays narrative={status?.panel?.narrative ?? null} facts={status?.panel?.watch?.facts ?? []} />
      <RecentActivity repo={repo} />
    </>
  );
}
