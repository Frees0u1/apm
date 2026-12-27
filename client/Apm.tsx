// The APM view (the Status page, docs/design.md section 9). The engine panel is in EnginePanel.tsx, the side panels in ApmSide.tsx
// (the Runs panel and its task brief are in Agents › Lite, AgentsLite.tsx); its configuration page is in ApmSettings.tsx. Every read is a
// subscription the server pushes (server/apm.ts); every write is an RPC that answers with what the CLI said.
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView, useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { RefreshControl, View } from "react-native";
import {
  engineStatus, forYouFeed, inbox, runsFeed, runtimeFeed, supervisorBindClaim, supervisorStart, whoami,
  type EngineStatus, type Inbox, type FeedGateState, type RepoEngineSnapshot, type RuntimeEntry,
} from "../shared/contracts";
import { keptGet, keptPut, type KEPT_CONTRACTS } from "./kept-data";
import type { ZodType } from "zod";
import { engineStatusSchema, inboxSchema, runsFeedSchema, runtimeFeedSchema, forYouFeedSchema } from "../shared/contracts";
import { createFeedReceiver } from "../shared/feed-delta";
import { feedGate, mergeGates, matchesRepo, savedFeed } from "./feed-gate";
import { useT } from "./i18n";
import { useAct, useLockedAct, type Act } from "./act";
import { surfaceLocked } from "./kept-locks";
import { useBoardSubscription } from "./board-subscription";
import { SupervisorSays } from "./ApmFeeds";
import { RecentActivity, Runtime } from "./ApmSide";
import { EngineBanners } from "./EngineBanners";
import { EnginePanel } from "./EnginePanel";
import { useUi } from "./kit";
import { keptOptions, readKept } from "./kept-read";
import { LIST_GC_MS, refreshApm, useUserRefresh } from "./refresh";
import { useShellFeeds } from "./RepoEngines";
import { ALL_VIEWS, TAB } from "./tab-timings.ts";
import { useSharedSubTiming, useTabFirstContent } from "./useTabTiming";
import { contentWidth, space } from "./tokens";

/* ---------- Data ---------- */

// The latest event of a subscription, with its connection state and its loading gate (client/feed-gate.ts). A new
// repository starts from its own saved event. The gate is memoized on its state and error, so a memo that lists it reruns only on a change.
// `views` names the views that wait for the feed: its first push is recorded on a tab open of those views (client/tab-timings.ts).
// A feed that the shell keeps for every view names none, or only the view that waits for it.
const NO_VIEWS: readonly string[] = [];
const AGENTS_VIEW: readonly string[] = ["agents"];
const APM_VIEW: readonly string[] = ["apm"];
function useFeed<T extends { repo: string }>(sub: Parameters<typeof useBoardSubscription>[0], repo: string, name: keyof typeof KEPT_CONTRACTS, schema: ZodType<T>, views: readonly string[] = NO_VIEWS) {
  const t = useT();
  const key = repo.toLowerCase();
  const seed = (): { key: string; value: T | null; keptAt: number | null } => {
    const saved = keptGet(key, name, schema);
    return savedFeed(key, saved);
  };
  const [data, setData] = useState(seed);
  const current = data.key === key ? data : seed();
  if (current !== data) setData(current);
  const keptAt = current.keptAt;
  const stale = keptAt !== null;
  // Every feed of the shell and the tabs asks for the compact event (server/compact.ts) and, after the first event, for
  // deltas (shared/feed-delta.ts). The receiver rebuilds the full state; a delta that does not fit asks for a new subscription.
  const input = useMemo(() => ({ repo, compact: true, delta: true }), [repo]);
  const [receiver] = useState(() => createFeedReceiver<T>((x) => { const r = schema.safeParse(x); return r.success ? r.data : null; }));
  const state = useBoardSubscription(sub, input, (raw) => {
    if (!matchesRepo(key, raw as T)) return;
    const got = receiver.receive(key, raw);
    if ("resubscribe" in got) return "resubscribe";
    keptPut(key, name, got.event);
    setData({ key, value: got.event, keptAt: null });
    return got.delta ? "delta" : undefined;
  }, { trackTiming: views, cachedAtStart: stale });
  const value = current.value;
  const g = feedGate(t, state, value !== null, stale);
  const gate = useMemo<FeedGateState>(() => ({ stale, keptAt, state: g.state, error: g.error, retry: state.retry }), [stale, keptAt, g.state, g.error, state.retry]);
  return { data: value, state, gate, stale, keptAt };
}
// Agents › Lite reads the same two feeds as the Engine panel: the live runs (with the rows' paging fields) and the runtime holds.
export const useRunsFeed = (repo: string) => useFeed(runsFeed as never, repo, "runsFeed", runsFeedSchema, ALL_VIEWS);
export const useRuntimeFeed = (repo: string) => useFeed(runtimeFeed as never, repo, "runtimeFeed", runtimeFeedSchema, ALL_VIEWS);
const useEngineStatus = (repo: string, views?: readonly string[]) => useFeed(engineStatus as never, repo, "engineStatus", engineStatusSchema, views);
// The For you model of the repository (`apm.for-you`, server/for-you.ts): Needs you and the For you badge read it.
export const useForYouFeed = (repo: string, views?: readonly string[]) => useFeed(forYouFeed as never, repo, "forYouFeed", forYouFeedSchema, views);
// The shell's part: the status (Supervisor outbox) and the inbox (the engine chip, the Tasks cards, the answered cards).
export type ShellEngine = Pick<RepoEngineSnapshot, "status" | "inbox" | "inboxError"> & { gates: { status: FeedGateState; inbox: FeedGateState } };
export function useShellEngine(repo: string, views?: readonly string[]): ShellEngine {
  const status = useEngineStatus(repo, views);
  const box = useFeed<Inbox>(inbox as never, repo, "inbox", inboxSchema);
  return {
    status: status.data,
    inbox: box.data,
    // A stalled inbox counts too: Needs you shows the error with Retry, not an endless skeleton.
    inboxError: box.gate.state === "failed" ? box.gate.error : null,
    gates: { status: status.gate, inbox: box.gate },
  };
}
// The part that For you, Tasks and Agents open: the live runs, the queued jobs and the runtime holds.
type TabEngine = Pick<RepoEngineSnapshot, "runs" | "queued" | "runtime" | "runtimeError"> & { gates: { runs: FeedGateState; runtime: FeedGateState } };
export function useTabEngine(repo: string): TabEngine {
  const runs = useFeed(runsFeed as never, repo, "runsFeed", runsFeedSchema, ALL_VIEWS);
  const runtime = useFeed(runtimeFeed as never, repo, "runtimeFeed", runtimeFeedSchema, ALL_VIEWS);
  return {
    runs: runs.data?.runs ?? null, queued: runs.data?.queued ?? null,
    runtime: runtime.data?.entries ?? null,
    runtimeError: runtime.data?.error ?? null,
    gates: { runs: runs.gate, runtime: runtime.gate },
  };
}
export function useRepoEngineSnapshot(repo: string): RepoEngineSnapshot {
  const { gates: shellGates, ...shell } = useShellFeeds(repo);
  const { gates: tabGates, ...tab } = useTabEngine(repo);
  return { ...shell, ...tab, feeds: { ...shellGates, ...tabGates } };
}

// The maintainer's gh login, so a run they started reads "started by you".
// The last good name is kept per repository (client/kept-read.ts), so the label is there at once; a failed read keeps it.
const ME_STALE_MS = 5 * 60_000;
export function useMe(repo: string): string | null {
  const fetch = useRpc(whoami);
  const key = ["apm", "me", repo] as const;
  const q = useQuery({
    queryKey: key,
    // The signed-in name is only a label: a failed read leaves it empty and the view works without it.
    queryFn: (ctx) => readKept(ctx, { repo, contract: whoami, views: AGENTS_VIEW, good: (r) => r.user !== null && r.error === null }, () => fetch({})),
    retry: false, gcTime: LIST_GC_MS,
    ...keptOptions({ key, repo, name: whoami.name, schema: whoami.output, staleMs: ME_STALE_MS }),
  });
  return q.data?.user ?? null;
}

/* ---------- The APM view (9.2) ---------- */

// The repository comes from the Board title (docs/design.md 2.1): this view has no picker of its own.
export function ApmView(p: { repo: string; onSettings(repo: string): void; openAgent?: (agentId: string) => void }) {
  const toast = useToast();
  return (
    <View style={{ flex: 1 }}>
      <StatusTab key={p.repo} repo={p.repo} toast={toast} openAgent={p.openAgent} onSettings={() => p.onSettings(p.repo)} />
    </View>
  );
}

/* ---------- Status tab (9.3) ---------- */

function StatusTab(p: { repo: string; toast: ToastApi; openAgent?: (agentId: string) => void; onSettings(): void }) {
  const { c, compact } = useUi();
  const qc = useQueryClient();
  const { status, gates } = useShellFeeds(p.repo);
  const [fedAtOpen] = useState(() => status !== null);
  const feed = useRunsFeed(p.repo);
  const runtime = useRuntimeFeed(p.repo);
  useSharedSubTiming("apm.engine.status", status !== null, gates.status.state === "failed", APM_VIEW);
  useTabFirstContent(status !== null || gates.status.state === "failed", { label: TAB.apm, cached: fedAtOpen ? "apm.engine.status" : undefined });
  const a = useAct(p.toast);
  const bannerWrites = useLockedAct(a, surfaceLocked("engineBanners", { status: gates.status }));
  const startSupervisor = useRpc(supervisorStart);
  const bindClaim = useRpc(supervisorBindClaim);
  // A phone pull reads again what the view pulls (the feeds are live): the Recent activity query.
  const pull = useUserRefresh(() => refreshApm(qc));
  // The Engine panel counts the live runs from the feed; the Runs panel itself is in Agents › Lite.
  // A failed or stalled status feed shows its error with Retry where the Engine panel's skeleton stood (FeedGate).
  const engine = <EnginePanel repo={p.repo} data={status} gate={status ? mergeGates(gates.status, feed.gate) ?? gates.status : gates.status} runs={feed.data?.runs ?? null} a={a} openAgent={p.openAgent} onSettings={p.onSettings} />;
  const side = <SidePanels repo={p.repo} status={status} runtime={runtime.data} gate={runtime.gate} a={a} />;
  const gap = compact ? space[4] : space[5];
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: compact ? space[3] : space[6], paddingTop: space[2], paddingBottom: space[7] }}
      refreshControl={compact ? <RefreshControl refreshing={pull.refreshing} onRefresh={pull.start} tintColor={c.foregroundMuted} /> : undefined}>
      <View style={{ width: "100%", maxWidth: contentWidth.panel, alignSelf: "center", gap }}>
        <EngineBanners data={status} a={a} writes={bannerWrites} repo={p.repo} onCreateSupervisor={() => startSupervisor({ repo: p.repo })} onBindClaim={() => bindClaim({ repo: p.repo })} />
        <View style={{ gap }}>{engine}{side}</View>
      </View>
    </ScrollView>
  );
}

function SidePanels({ repo, status, runtime, gate, a }: { repo: string; status: EngineStatus | null; runtime: { entries: RuntimeEntry[]; error: string | null } | null; gate: FeedGateState; a: Act }) {
  return (
    <>
      <Runtime repo={repo} entries={runtime?.entries ?? null} error={runtime?.error ?? null} gate={gate} a={a} />
      <SupervisorSays narrative={status?.panel?.narrative ?? null} facts={status?.panel?.watch?.facts ?? []} />
      <RecentActivity repo={repo} />
    </>
  );
}
