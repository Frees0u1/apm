import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings, useSubscription } from "@getpaseo/plugin/client";
import {
  copyText, FlatList, Icon, Loading, Markdown, ScrollView, TextInput, useToast,
} from "@getpaseo/plugin/client/ui";
import { type QueryClient, useIsFetching, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  ActivityIndicator, Animated, Platform, Pressable, RefreshControl, Text, View,
  type ScrollView as NativeScrollView, type TextInput as NativeTextInput, type ViewStyle,
} from "react-native";
import {
  acceptDesign, activeImplementerRun, apmSettings, approvePr, boardChanges, boardSettingsDirty, boardColumns, boardIssues, boardPrs, canMoveTo, checkCheckouts, checkRepos, DEFAULT_STATES, DEFAULT_WINDOW, columnOf, commentIssue, createScopeMerger, dropTarget, importLegacy, inboxItems, issuePrimaryAction, issueStage, keyOf, legacyConfig, linkedPrForIssue, listRepos, LIVE_RUN_STATES, moveIssue, prSummary, repoName,
  repoFormats, repoWorkflows, requestProviders, runGet, selfApprovePr, settingsSchema, STALE_DESIGN, STALE_HEAD, startWork, toggleManual, unblockTarget, webhookDirty, webhookNewSecret, webhookScopes, webhookSetupCommand, webhookStatus, whoami, workingRunForIssue, type Issue, type Pr, type RepoEngineSnapshot, type Settings, type StatsWindow,
} from "../shared/contracts";
import { applied, prActKey, type PrAct, type PrList } from "./prAction";
import { alreadyRunningDescription, waitForRunAgent, type AlreadyRunningTarget } from "./startWorkFlow";
import { Draggable, DropZone } from "./dnd";
import { moveDirection, recordTravel, reduced, springTo, useAnimatedValue, useCardMotion, useEnter, useFlowScroll, usePresence, useReduceMotion, useViewEnter, type Entry } from "./motion";
import { Banner, Btn, Chip, GhBanner, IconButton, InlineError, MONO, msg, open, PickRow, Segmented, SettingGroup, SettingInput, SettingRow, Sheet, signedOut, Switch, Tabs, TABULAR, UiContext, useUi, type Ui, Press, Card, Skeleton, Empty, Slot } from "./kit";
import { ApmSettingsTab } from "./ApmSettings";
import { ApmView, EngineChip, NeedsYou, useCollapsed, useRepoEngineSnapshot } from "./Apm";
import { AgentRow, AgentsProvider, useLiveAgentId } from "./Agents";

import { cleanCheckouts, PrAgents, refreshStats, StatsSettings, StatsView, usePrAgents } from "./Stats";
import { NewRequestButton, RequestFab, RequestsIndicator, RequestsProvider, useRequests } from "./Requests";
import { age, approvalConfirmation, enterChoice, firstLine, matchesRepo, neededPreview, reviewBadge, reviewSections, stageOf } from "./format";
import { progressDetail, progressParts } from "../shared/progress";
import { ApmBrandMark, ApmLockup } from "./brand";
import { boardFamilies, cachedTone, hoverStep, isDarkSurface, MANUAL_FAMILY, mutedOn, parse, stateFamily, type Family, type Tone } from "./tint";
import { columnTitle, stateIcon, stateShape, type StateShape } from "./state-icon";
import { boardSurfaces, radius, space, type } from "./tokens";

type BoardView = "tasks" | "reviews" | "stats" | "apm";
// The tab order: a view enters from the side of the tab that was chosen (the settings page is not a tab, so it fades in).
const VIEW_ORDER: readonly string[] = ["reviews", "tasks", "stats", "apm"];
// Plugin settings as loaded, the gh login, and a save that throws so mutations can show why it failed.
type ConfigData = { settings: Settings; user: string | null; error: string | null; save(next: Settings): Promise<void> };

const REFRESH_MS = 60_000;
// While the webhook listener is up the lists are refetched on each delivery; polling only catches a missed one.
const LIVE_REFRESH_MS = 10 * 60_000;
// A list fetched this recently is reused when a view mounts or the window gains focus; webhook deliveries, mutations and
// the Refresh button invalidate the query and still refetch.
const LIST_STALE_MS = 30_000;
const LiveContext = createContext(false);
const useRefreshMs = () => (useContext(LiveContext) ? LIVE_REFRESH_MS : REFRESH_MS);

function useIssues() {
  const list = useRpc(boardIssues);
  const ms = useRefreshMs();
  return useQuery({ queryKey: ["apm", "issues"], queryFn: () => list({}), refetchInterval: ms, staleTime: LIST_STALE_MS });
}
function usePrs(enabled = true, ms?: number) {
  const list = useRpc(boardPrs);
  const every = useRefreshMs();
  // What the user just did is laid over the server's list until the server shows it (client/prAction.ts).
  const version = useSyncExternalStore(applied.subscribe, applied.version);
  const select = useCallback((d: PrList) => applied.overlay(d), [version]); // eslint-disable-line react-hooks/exhaustive-deps -- re-selects when a record is added or dropped
  const q = useQuery({ queryKey: ["apm", "prs"], queryFn: () => list({}), refetchInterval: ms ?? every, staleTime: LIST_STALE_MS, enabled, select });
  const qc = useQueryClient();
  useEffect(() => {
    const raw = qc.getQueryData<PrList>(["apm", "prs"]);
    if (raw) applied.settle(raw);
  }, [qc, q.dataUpdatedAt]);
  return q;
}

// One-time import of the pre-0.2.0 settings file. Runs once per host; legacyImported stops it for good.
function useLegacyImport(state: ReturnType<typeof useSettings<typeof settingsSchema>>) {
  const read = useRpc(legacyConfig);
  const toast = useToast();
  const started = useRef(false);
  useEffect(() => {
    if (state.status !== "ready" || state.values.legacyImported || started.current) return;
    started.current = true;
    void (async () => {
      const r = await read({});
      // An unreadable file is reported once and not tried again; the user sets the repositories by hand.
      if (r.error) toast.error(`${r.error}. Choose your repositories in Board settings.`);
      if (await state.save(importLegacy(state.values, r.found), state.revision) && r.found?.repos.length) toast.show(`Imported settings from ${r.path}`);
    })().catch((e) => toast.error(`Couldn't import the old settings: ${msg(e)}`));
  }, [state.status]); // eslint-disable-line react-hooks/exhaustive-deps -- once the settings are ready
}

// The issue a New request just filed: its card is outlined for 2 s (docs/design.md 6.4 step 7).
const HighlightContext = createContext<string | null>(null);
// The repositories in Settings order: one lane each on the boards (docs/design.md section 7).
const ReposContext = createContext<string[]>([]);
// Opens the APM panel on a repository, optionally opening a specific run's sheet (docs/design.md 9.2).
const OpenApmContext = createContext<(repo: string, runId?: string) => void>(() => {});
// Opens the Reviews view focused on a PR (expanding its summary) from a Tasks card's Review / Review design button.
// consume clears the request once the Reviews list has opened it.
const FocusPrContext = createContext<{ focus: { key: string; nonce: number } | null; consume(): void }>({ focus: null, consume: () => {} });
// Opens the Reviews view scrolled to Needs you (the engine chip with cards waiting). The nonce changes on every request.
const OpenNeedsContext = createContext<{ nonce: number; open(): void }>({ nonce: 0, open: () => {} });

export function ApmScreen({ theme, layout, params, navigation }: PluginScreenProps) {
  const reduceMotion = useReduceMotion();
  const qc = useQueryClient();
  const [highlight, setHighlight] = useState<string | null>(null);
  const [compose, setCompose] = useState<{ open: number; list: number; preview: { id: string; nonce: number } | null }>({ open: 0, list: 0, preview: null });
  const store = useSettings(apmSettings);
  useLegacyImport(store);
  const fetchUser = useRpc(whoami);
  const who = useQuery({ queryKey: ["apm", "whoami"], queryFn: () => fetchUser({}) });
  const settings = store.status === "ready" ? store.values : null;
  const repos = settings?.repos ?? [];
  const configured = repos.length > 0;
  const multi = repos.length > 1;
  const ui = useMemo<Ui>(
    () => ({ c: theme.colors, base: theme.colors, compact: layout.compact, touch: layout.compact || layout.platform !== "web", reduceMotion, multi }),
    [theme.colors, layout.compact, layout.platform, reduceMotion, multi],
  );
  const c = ui.c;
  const [view, setView] = useState<BoardView>("reviews");
  // Settings is one view with two panes (docs/design.md 9.1): null when closed. apmRepo is the repository the APM pane shows.
  const [panel, setPanel] = useState<{ pane: SettingsPane; apmRepo: string } | null>(null);
  const settingsOpen = panel !== null;
  const closeSettings = () => setPanel(null);
  const openSettings = (pane: SettingsPane, repo?: string) => setPanel({ pane, apmRepo: repo ?? panel?.apmRepo ?? "" });
  // The compact column picked per board, kept across board switches.
  const [picked, setPicked] = useState<Record<BoardView, string | undefined>>({ tasks: undefined, reviews: undefined, stats: undefined, apm: undefined });
  // The Stats view's window and repository, kept across view switches (docs/design.md 8.2).
  const [statsWindow, setStatsWindow] = useState<StatsWindow>(DEFAULT_WINDOW);
  const [statsRepo, setStatsRepo] = useState("");
  // The APM panel's repository, tab and optional run to open (docs/design.md 9), kept across view switches.
  const [apmRepo, setApmRepo] = useState("");
  const [apmRun, setApmRun] = useState<{ run: string; nonce: number } | null>(null);
  const [focusPr, setFocusPr] = useState<{ key: string; nonce: number } | null>(null);
  const focusValue = useMemo(() => ({ focus: focusPr, consume: () => setFocusPr(null) }), [focusPr]);
  const [needsNonce, setNeedsNonce] = useState(0);
  const needsValue = useMemo(() => ({ nonce: needsNonce, open: () => { setView("reviews"); setPanel(null); setNeedsNonce((n) => n + 1); } }), [needsNonce]);
  const openApm = (repo: string, runId?: string) => {
    setApmRepo(repo);
    setApmRun((prev) => (runId ? { run: runId, nonce: (prev?.nonce ?? 0) + 1 } : null));
    setView("apm");
    closeSettings();
  };
  const enter = useViewEnter(settingsOpen ? "settings" : view, VIEW_ORDER, reduceMotion);
  const openReview = (pr: Pr | null) => {
    setView("reviews");
    closeSettings();
    if (pr) {
      const k = keyOf(pr);
      setHighlight(k);
      setFocusPr((prev) => ({ key: k, nonce: (prev?.nonce ?? 0) + 1 }));
    }
  };
  // GitHub webhook deliveries (settings: Webhook): refetch only when the delivery version advances, and only the
  // lists the burst's events can change (an issue-only burst skips the PR lists, a check-only burst the issue list).
  const [live, setLive] = useState(false);
  const lastChangeVersion = useRef<number | null>(null);
  // Bursts more than the server's coalescing window apart are merged again here into one refetch per list. A fetch
  // already running (a poll, say) is restarted, never reused: it may have read GitHub before the delivery.
  const merger = useMemo(() => createScopeMerger((scopes) => {
    if (scopes.issues) void qc.invalidateQueries({ queryKey: ["apm", "issues"] });
    if (scopes.prs) {
      void qc.invalidateQueries({ queryKey: ["apm", "prs"] });
      void qc.invalidateQueries({ queryKey: ["apm", "summary"] });
    }
  }), [qc]);
  useEffect(() => () => merger.cancel(), [merger]);
  useSubscription(boardChanges, {}, (event) => {
    setLive(event.live);
    if (lastChangeVersion.current !== null && event.version > lastChangeVersion.current) merger.push(webhookScopes(event.events));
    lastChangeVersion.current = event.version;
  });
  const prs = usePrs(configured, live ? LIVE_REFRESH_MS : REFRESH_MS);
  const data: ConfigData | null = settings && who.data ? {
    settings, user: who.data.user, error: who.data.error,
    save: async (next) => {
      if (store.status !== "ready" || !(await store.save(next, store.revision))) throw new Error("Couldn't save the settings. They may have changed elsewhere; reopen Board settings and try again.");
    },
  } : null;
  const retry = () => { void store.reload(); void who.refetch(); };
  const openAgent = useMemo(() => (navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined), [navigation]);
  // Show a filed issue: the Tasks board, the card outlined, the list fetched again so the card is there.
  const showIssue = (repo: string, number: number) => {
    setView("tasks");
    closeSettings();
    setHighlight(`${repo}#${number}`);
    void qc.invalidateQueries({ queryKey: ["apm", "issues"] });
  };
  useEffect(() => {
    if (!highlight) return;
    const t = setTimeout(() => setHighlight(null), 2000);
    return () => clearTimeout(t);
  }, [highlight]);
  // Screen params from a notification or the command center: issue (+repo), preview, requests, compose.
  const paramKey = JSON.stringify(params ?? {});
  // A navigation command from outside: showIssue also invalidates a query, which must not run during render, so this stays an effect.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- applies a one-shot navigation command (params) that arrives from outside; it cannot be derived from state
    if (params?.issue && params.repo) showIssue(params.repo, Number(params.issue));
    if (params?.preview) setCompose((x) => ({ ...x, preview: { id: params.preview!, nonce: (x.preview?.nonce ?? 0) + 1 } }));
    else if (params?.requests) setCompose((x) => ({ ...x, list: x.list + 1 }));
    if (params?.compose) setCompose((x) => ({ ...x, open: x.open + 1 }));
  }, [paramKey]); // eslint-disable-line react-hooks/exhaustive-deps -- paramKey stands for params

  let body: ReactNode;
  if (store.status === "loading" || who.isLoading) body = <Loading />;
  else if (store.status === "error" || store.status === "invalid") {
    body = (
      <View style={{ padding: 16 }}>
        <Banner text={`Couldn't load settings: ${store.error}`} onRetry={retry}>
          {store.status === "invalid" ? <Btn kind="secondary" label="Reset settings" a11y="Reset APM settings" onPress={() => void store.reset()} /> : null}
        </Banner>
      </View>
    );
  } else if (!data) body = <View style={{ padding: 16 }}><LoadError what="your GitHub login" error={who.error} onRetry={retry} /></View>;
  else if (!configured) body = <Onboarding data={data} onRetry={retry} />;
  else {
    const pick = (k: string) => setPicked((p) => ({ ...p, [view]: k }));
    body = (
      <RequestsProvider repos={repos} signedIn={!!data.user}
        openAgent={openAgent}
        onFiled={(row) => { if (row.number) showIssue(row.repo, row.number); }}>
        <RepoEnginesProvider repos={repos}>
        <OpenRequests signal={compose} />
        <Toolbar view={settingsOpen ? null : view} repos={repos} prs={prs.data?.prs ?? NO_PRS} settings={settingsOpen} live={live} onOpenApm={openApm}
          onView={(v) => { setView(v); closeSettings(); }} onSettings={() => (settingsOpen ? closeSettings() : openSettings("board", apmRepo))} />
        <HighlightContext.Provider value={highlight}>
          <LiveContext.Provider value={live}>
          <ReposContext.Provider value={repos}>
          <OpenApmContext.Provider value={openApm}>
          <FocusPrContext.Provider value={focusValue}>
          <OpenNeedsContext.Provider value={needsValue}>
          <Animated.View style={[{ flex: 1 }, enter]}>
          {panel ? <SettingsView data={data} onRetry={retry} pane={panel.pane} onPane={(pane) => openSettings(pane)} apmRepo={repos.includes(panel.apmRepo) ? panel.apmRepo : repos.includes(apmRepo) ? apmRepo : repos[0]} onApmRepo={(r) => setPanel({ pane: "apm", apmRepo: r })} />
            : view === "tasks" ? <TaskBoard picked={picked.tasks} onPick={pick} openAgent={openAgent} prs={prs.data?.prs ?? NO_PRS} onOpenReview={openReview} />
            : view === "stats" ? <StatsView repos={repos} window={statsWindow} onWindow={setStatsWindow} repo={statsRepo} onRepo={setStatsRepo} onOpenSettings={() => openSettings("board")} />
            : view === "apm" ? <ApmView repos={repos} repo={repos.includes(apmRepo) ? apmRepo : repos[0]} onRepo={setApmRepo} onSettings={(r) => openSettings("apm", r)} openAgent={openAgent} openRun={apmRun} onConsumeOpenRun={() => setApmRun(null)} />
            : <ReviewBoard q={prs} openAgent={openAgent} />}
          </Animated.View>
          </OpenNeedsContext.Provider>
          </FocusPrContext.Provider>
          </OpenApmContext.Provider>
          </ReposContext.Provider>
          </LiveContext.Provider>
        </HighlightContext.Provider>
        {ui.compact && !settingsOpen ? <RequestFab /> : null}
        </RepoEnginesProvider>
      </RequestsProvider>
    );
  }
  return (
    <UiContext.Provider value={ui}>
      <View style={{ flex: 1, backgroundColor: c.surface0 }}>{body}</View>
    </UiContext.Provider>
  );
}

// Opens the sheet, preview, or Requests list when a screen param asks for it (inside the provider, which owns them).
function OpenRequests({ signal }: { signal: { open: number; list: number; preview: { id: string; nonce: number } | null } }) {
  const ctl = useRequests();
  useEffect(() => { if (signal.open && ctl) ctl.compose(); }, [signal.open]); // eslint-disable-line react-hooks/exhaustive-deps -- fire only when the signal changes, not when ctl does
  useEffect(() => { if (signal.list && ctl) ctl.openList(); }, [signal.list]); // eslint-disable-line react-hooks/exhaustive-deps -- fire only when the signal changes, not when ctl does
  useEffect(() => { if (signal.preview && ctl) ctl.openPreview(signal.preview.id); }, [signal.preview?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps -- fire only when the nonce changes, not when ctl does
  return null;
}

/* ---------- Toolbar: brand and repository, then the engine, requests and settings; the view tabs on a row under it ---------- */

function Toolbar(p: { view: BoardView | null; repos: string[]; prs: Pr[]; settings: boolean; live: boolean; onView(v: BoardView): void; onSettings(): void; onOpenApm(repo: string): void }) {
  const { c, compact } = useUi();
  const needs = useContext(OpenNeedsContext);
  const engines = useContext(RepoEnginesContext);
  // The Reviews badge: PRs to review you can act on (any design review, and code reviews except your own PRs in a
  // repository that does not approve them with a comment) plus the Needs you cards, a PR counted once.
  const badge = reviewBadge(
    p.prs.filter((x) => x.column === "review" && (x.draft || !x.mine || !!x.selfApprove)),
    p.repos.flatMap((repo) => (engines.get(repo.toLowerCase())?.inbox ? inboxItems(engines.get(repo.toLowerCase())!.inbox!) : []).map((it) => ({ repo, pr: it.kind === "mergeHold" ? it.entry.pr : "pr" in it ? it.pr : undefined }))),
  );
  const qc = useQueryClient();
  const key = ["apm", p.settings ? "workflows" : p.view === "tasks" ? "issues" : p.view === "stats" ? "stats" : p.view === "apm" ? "config" : "prs"];
  const fetching = useIsFetching({ queryKey: key }) > 0;
  const one = p.repos.length === 1 ? p.repos[0] : null;
  return (
    <View style={{ paddingHorizontal: compact ? space[3] : space[4], borderBottomWidth: 1, borderColor: c.border }}>
      <View style={{ minHeight: compact ? 52 : 56, flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <ApmBrandMark size={compact ? 26 : 28} />
        {one ? (
          <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground }}>{one}</Text>
        ) : p.repos.length > 1 ? (
          <Text accessibilityLabel={p.repos.join(", ")} style={{ fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground }}>{p.repos.length} repos</Text>
        ) : null}
        <View style={{ flex: 1 }} />
        {p.live ? (
          <View accessible accessibilityLabel="Live updates on" style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c.statusSuccess }} />
            {compact ? null : <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>Live</Text>}
          </View>
        ) : null}
        {/* With one repository the engine shows here, not in its lane header; several keep a chip in each lane header. */}
        {one ? <EngineChip repo={one} dotOnly={compact} onOpen={() => p.onOpenApm(one)} onOpenNeeds={needs.open} /> : null}
        <RequestsIndicator />
        {compact ? null : <NewRequestButton />}
        {compact ? null : (
          <IconButton icon="RefreshCw" label="Refresh" busy={fetching} onPress={() => {
            // Stats asks the server for a fresh read too, past its 2-minute cache.
            if (p.view === "stats" && !p.settings) return void refreshStats(qc);
            void qc.invalidateQueries({ queryKey: key });
          }} />
        )}
        <IconButton icon="Settings" label="Settings" pressed={p.settings} onPress={p.onSettings} />
      </View>
      <Tabs a11y="Views" value={p.view} onChange={p.onView}
        options={[{ value: "reviews", label: "Reviews", count: badge }, { value: "tasks", label: "Tasks" }, { value: "stats", label: "Stats" }, { value: "apm", label: "APM" }]} />
    </View>
  );
}

/* ---------- Tasks: columns are state labels; drag (web) or Move swaps the label ---------- */

const NONE = "__none__";
const ISSUE_START = ["apm", "issue-start"];

// Per-repository engine snapshot for Tasks cards (Start now refusal reasons, Working run lookup, Blocked engine waits).
// Shares the same cached `engine panel --json` read as EngineChip on the server (server/apm.ts).
const RepoEnginesContext = createContext<Map<string, RepoEngineSnapshot>>(new Map());

function RepoEngineSub({ repo, onUpdate }: { repo: string; onUpdate(repo: string, snap: RepoEngineSnapshot): void }) {
  const snap = useRepoEngineSnapshot(repo);
  useEffect(() => {
    onUpdate(repo, snap);
  }, [repo, snap.status, snap.inbox, snap.inboxError, snap.runs, snap.runtime, onUpdate]); // eslint-disable-line react-hooks/exhaustive-deps -- snap is a new object each render; its fields are listed
  return null;
}

function RepoEnginesProvider({ repos, children }: { repos: string[]; children: ReactNode }) {
  const [map, setMap] = useState<Map<string, RepoEngineSnapshot>>(() => new Map());
  const repoKey = repos.map((r) => r.toLowerCase()).join("\0");
  // Snapshots of repositories that left the list are dropped (adjusted during render).
  const keep = new Set(repoKey ? repoKey.split("\0") : []);
  let stale = false;
  for (const k of map.keys()) if (!keep.has(k)) { stale = true; break; }
  if (stale) {
    const next = new Map<string, RepoEngineSnapshot>();
    for (const [k, v] of map) if (keep.has(k)) next.set(k, v);
    setMap(next);
  }
  const onUpdate = useMemo(() => (repo: string, snap: RepoEngineSnapshot) => {
    const k = repo.toLowerCase();
    setMap((prev) => {
      const cur = prev.get(k);
      if (cur && cur.status === snap.status && cur.inbox === snap.inbox && cur.inboxError === snap.inboxError && cur.runs === snap.runs && cur.runtime === snap.runtime) return prev;
      const next = new Map(prev);
      next.set(k, snap);
      return next;
    });
  }, []);
  return (
    <RepoEnginesContext.Provider value={map}>
      {repos.map((r) => <RepoEngineSub key={r} repo={r} onUpdate={onUpdate} />)}
      {children}
    </RepoEnginesContext.Provider>
  );
}

function TaskBoard({ picked, onPick, openAgent, prs, onOpenReview }: { picked?: string; onPick(k: string): void; openAgent?: (agentId: string) => void; prs: Pr[]; onOpenReview(pr: Pr | null): void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const key = ["apm", "issues"];
  const q = useIssues();
  // Columns and the blocked label come from the repositories' own workflow files, through the server.
  // Until they load, the default states give the board its column headers and loading blocks.
  const states = useMemo(() => q.data?.states ?? DEFAULT_STATES, [q.data]);
  // An issue's own repository's states fold its column and decide its moves; the union stands in until they load.
  const statesOf = (i: { repo: string }) => q.data?.repoStates[i.repo] ?? states;
  const blocked = q.data?.blocked ?? null;
  const move = useRpc(moveIssue);
  const start = useRpc(startWork);
  const manualToggle = useRpc(toggleManual);
  // A card moves only inside its own repository's lane, so the drag and the hovered cell carry the repository.
  const [drag, setDrag] = useState<{ key: string; repo: string; from: string | null; states: string[] } | null>(null);
  const [hover, setHover] = useState<string | null>(null); // `${repo}\0${state}`
  // The Move sheet reads the issue from the latest data, so its rows follow a refresh while it is open.
  const [pickingKey, setPicking] = useState<string | null>(null);
  const picking = q.data?.issues.find((i) => keyOf(i) === pickingKey) ?? null;
  // An issue gone from a refresh closes the sheet for good, so it does not reopen when the issue comes back.
  if (pickingKey && q.data && !picking) setPicking(null);
  const [reveal, setReveal] = useState<{ col: string } | undefined>();
  const [detail, setDetail] = useState<string | null>(null); // key of the blocked issue whose sheet is open
  const [blocking, setBlocking] = useState<{ repo: string; number: number; from: string | null } | null>(null);
  const [alreadyRunning, setAlreadyRunning] = useState<AlreadyRunningTarget | null>(null);
  const setState = (v: { repo: string; number: number }, state: string | null) =>
    qc.setQueryData<IssueList>(key, (d) => d && { ...d, issues: d.issues.map((i) => (keyOf(i) === keyOf(v) ? { ...i, state } : i)) });
  const setManualFlag = (v: { repo: string; number: number }, manual: boolean) =>
    qc.setQueryData<IssueList>(key, (d) => d && { ...d, issues: d.issues.map((i) => (keyOf(i) === keyOf(v) ? { ...i, manual } : i)) });
  const manualMut = useMutation({
    mutationKey: ISSUE_MANUAL,
    mutationFn: (v: { repo: string; number: number; manual: boolean }) => manualToggle({ repo: v.repo, kind: "issue", number: v.number, manual: v.manual }),
    onMutate: async (v) => {
      await qc.cancelQueries({ queryKey: key });
      setManualFlag(v, v.manual);
    },
    onError: (e, v) => {
      setManualFlag(v, !v.manual);
      toast.error(`Couldn't ${v.manual ? "take over" : "hand back"} #${v.number}. ${msg(e)}`);
    },
    onSuccess: (_, v) => toast.show(v.manual ? `Took over #${v.number} manually` : `Handed #${v.number} back to APM`, { variant: "success" }),
    onSettled: () => {
      void refetchAfterLastWrite(qc);
      void qc.invalidateQueries({ queryKey: ["apm", "prs"] });
    },
  });
  const togglingManual = useMutationState({
    filters: { mutationKey: ISSUE_MANUAL, status: "pending" },
    select: (m) => keyOf(m.state.variables as { repo: string; number: number }),
  });
  const mut = useMutation({
    mutationKey: ISSUE_MOVE,
    mutationFn: (v: MoveVars) => move({ repo: v.repo, number: v.number, to: v.to, reason: v.reason, needed: v.needed }),
    onMutate: async (v) => {
      await qc.cancelQueries({ queryKey: key });
      setState(v, v.to);
    },
    // Roll back only this card, so a second move in flight is not undone with it.
    onError: (e, v) => {
      recordTravel(keyOf(v), directionOf(v.repo, v.to, v.from)); // the card travels back the way it came
      setState(v, v.from);
      if (!v.inDialog) toast.error(`Couldn't move #${v.number}. Moved back to ${v.from ?? "No state"}. ${msg(e)}`);
    },
    // Refetch only when the last move settles; an earlier refetch would overwrite cards still moving optimistically.
    onSettled: () => refetchAfterLastWrite(qc),
  });
  const moving = useMutationState({
    filters: { mutationKey: ISSUE_MOVE, status: "pending" },
    select: (m) => keyOf(m.state.variables as MoveVars),
  });
  const startMut = useMutation({
    mutationKey: ISSUE_START,
    mutationFn: (v: { repo: string; issue: number }) => start(v),
    onSuccess: (r, v) => {
      if (r.alreadyRunning) {
        void qc.invalidateQueries({ queryKey: ["apm", "issues"] });
        setAlreadyRunning({
          repo: v.repo,
          issue: v.issue,
          run: r.run,
          state: r.state,
          agentId: r.agentId,
        });
        return;
      }
      recordTravel(keyOf({ repo: v.repo, number: v.issue }), 1); // Start now moves the card on to Working
      toast.show(r.message || `Queued implementer for #${v.issue}`, { variant: "success" });
    },
    onError: (e, v) => { toast.error(`Couldn't start #${v.issue}. ${msg(e)}`); },
  });
  const starting = useMutationState({
    filters: { mutationKey: ISSUE_START, status: "pending" },
    select: (m) => {
      const v = m.state.variables as { repo: string; issue: number };
      return keyOf({ repo: v.repo, number: v.issue });
    },
  });
  // Columns in board order (shared/contracts.ts boardColumns), PendingDesign shown in Working.
  const cols = useMemo(() => {
    const each = Object.values(q.data?.repoStates ?? {});
    return boardColumns(...(each.length ? each : [states]));
  }, [q.data, states]);
  const columns = useMemo(() => {
    const by = new Map<string, Issue[]>([[NONE, []], ...cols.map((s) => [s, []] as [string, Issue[]])]);
    for (const i of q.data?.issues ?? []) by.get(i.state === null ? NONE : columnOf(i.state, q.data?.repoStates[i.repo] ?? states))?.push(i);
    return [...by].filter(([s, items]) => s !== NONE || items.length > 0);
  }, [q.data, states, cols]);
  const blockedLabels = useMemo(() => q.data?.blockedLabels ?? [], [q.data]);
  const families = useMemo(() => boardFamilies(cols, blockedLabels), [cols, blockedLabels]);
  // Drag and Move offer only the steps the issue's workflow allows from its state (shared/contracts.ts canMove).
  // Which way a move goes along the columns (null is the No state column).
  const directionOf = (repo: string, from: string | null, to: string | null) => {
    const own = q.data?.repoStates[repo] ?? states;
    const at = (s: string | null) => columns.findIndex(([col]) => col === (s === null ? NONE : columnOf(s, own)));
    return moveDirection(at(from), at(to));
  };
  const moveTo = (k: string, to: string) => {
    setDrag(null);
    setHover(null);
    const cur = q.data?.issues.find((i) => keyOf(i) === k);
    if (!cur || !canMoveTo(cur.state, to, statesOf(cur)) || moving.includes(k)) return;
    const v = { repo: cur.repo, number: cur.number, from: cur.state };
    recordTravel(k, directionOf(cur.repo, cur.state, to)); // where the card is now, so it can travel to its new place
    // Entering the blocked state needs a reason and what is needed, posted as a comment before the move.
    if (to === blocked) setBlocking(v);
    else mut.mutate({ ...v, to });
  };

  return (
    <AgentsProvider items={q.data?.issues ?? NO_ISSUES} overseers={q.data?.overseers ?? NO_OVERSEERS} openAgent={openAgent}>
      <Board
        noun="issues" width={272} query={q} picked={picked} onPick={onPick} reveal={reveal}
        empty={<Empty title="No open issues"><NewRequestButton /></Empty>}
        cols={columns.map(([state, items]) => ({
          key: state, title: state === NONE ? "No state" : columnTitle(state), name: state === NONE ? "No state" : state, items, family: families.get(state) ?? null,
          shape: stateShape(state === NONE ? null : state, blockedLabels),
          // A state the repository's workflow lacks is not a cell there (No state is in every repository).
          has: (repo: string) => {
            const own = q.data?.repoStates[repo] ?? states;
            return state === NONE || own.some((s) => columnOf(s, own) === state);
          },
          target: (repo: string) => !!drag && drag.repo === repo && hover === `${repo}\0${state}` && dropTarget(drag.from, state, drag.states),
          zone: state === NONE ? undefined : (repo: string, children: ReactNode) => {
            const cell = `${repo}\0${state}`;
            return (
              <DropZone accept={!!drag && drag.repo === repo && dropTarget(drag.from, state, drag.states)} onDrop={(n) => moveTo(n, state)}
                onHover={(on) => setHover((h) => (on ? cell : h === cell ? null : h))}>
                {children}
              </DropZone>
            );
          },
        }))}
        render={(i: Issue) => (
          <IssueCard issue={i} icon={{ shape: stateShape(i.state === null ? null : columnOf(i.state, statesOf(i)), blockedLabels), family: i.state === null ? null : families.get(columnOf(i.state, statesOf(i))) ?? null, label: i.state === null ? "No state" : columnTitle(columnOf(i.state, statesOf(i))) }} states={statesOf(i)} stage={issueStage(i.state, statesOf(i))} working={i.state !== null && columnOf(i.state, statesOf(i)) === "Working"} blocked={!!blocked && i.state === blocked}
            moving={moving.includes(keyOf(i))} starting={starting.includes(keyOf(i))} togglingManual={togglingManual.includes(keyOf(i))} prs={prs} openAgent={openAgent}
            onMove={() => setPicking(keyOf(i))} onReady={() => moveTo(keyOf(i), "PendingPick")} onStart={() => startMut.mutate({ repo: i.repo, issue: i.number })}
            onToggleManual={() => manualMut.mutate({ repo: i.repo, number: i.number, manual: !i.manual })} onOpenBlocked={() => setDetail(keyOf(i))} onOpenReview={onOpenReview}
            onDragStart={() => setDrag({ key: keyOf(i), repo: i.repo, from: i.state, states: statesOf(i) })} onDragEnd={() => { setDrag(null); setHover(null); }} />
        )}
      />
      <Sheet title={picking ? `Move #${picking.number}` : "Move"} open={!!picking} onOpenChange={(o) => { if (!o) setPicking(null); }} contentContainerStyle={{ padding: 8, gap: 0 }}>
          {/* Every column in board order; the card's state is checked, and steps the state machine forbids are disabled. */}
          {picking ? cols.map((s) => (
            <PickRow key={s} label={columnTitle(s)} current={picking.state === s} disabled={!canMoveTo(picking.state, s, statesOf(picking))}
              onPress={() => { const k = keyOf(picking); setPicking(null); setReveal({ col: s }); moveTo(k, s); }} />
          )) : null}
      </Sheet>
      <BlockedSheet issue={q.data?.issues.find((i) => keyOf(i) === detail) ?? null} setState={setState} onClose={() => setDetail(null)} />
      <BlockDialog target={blocking} onClose={() => setBlocking(null)}
        submit={(reason, needed) => mut.mutateAsync({ ...blocking!, to: blocked!, reason, needed, inDialog: true })} />
      <AlreadyRunningDialog target={alreadyRunning} openAgent={openAgent} onClose={() => setAlreadyRunning(null)} />
    </AgentsProvider>
  );
}
const NO_ISSUES: Issue[] = [];
const NO_PRS: Pr[] = [];
const NO_OVERSEERS: { repo: string; agentId: string }[] = [];

// Moves and replies both change cards optimistically. Refetch only when the last of them settles; an earlier
// refetch would overwrite cards still moving. Keys share the ["apm", "issue-write"] prefix for that count.
const ISSUE_MOVE = ["apm", "issue-write", "move"];
const ISSUE_REPLY = ["apm", "issue-write", "reply"];
const ISSUE_MANUAL = ["apm", "issue-write", "manual"];
const refetchAfterLastWrite = (qc: QueryClient) =>
  qc.isMutating({ mutationKey: ["apm", "issue-write"] }) <= 1 ? qc.invalidateQueries({ queryKey: ["apm", "issues"] }) : undefined;

type IssueList = { issues: Issue[]; errors: RepoError[]; states: string[]; repoStates: Record<string, string[]>; blocked: string | null; blockedLabels: string[]; overseers: { repo: string; agentId: string }[] };
type RepoError = { repo: string; message: string };
type MoveVars = { repo: string; number: number; to: string; from: string | null; reason?: string; needed?: string; inDialog?: boolean };

// Stays open while submitting and on failure, so typed text is never lost; errors show inline instead of a toast.
function BlockDialog({ target, onClose, submit }: {
  target: { repo: string; number: number } | null; onClose(): void; submit(reason: string, needed: string): Promise<unknown>;
}) {
  const { multi } = useUi();
  const number = target?.number ?? null;
  const [reason, setReason] = useState("");
  const [needed, setNeeded] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resets, setResets] = useState(0);
  // Closing the sheet clears it (adjusted during render when `number` becomes null).
  const [seenNumber, setSeenNumber] = useState(number);
  if (seenNumber !== number) {
    setSeenNumber(number);
    if (number === null) {
      setReason(""); setNeeded(""); setBusy(false); setError(null);
      setResets((n) => n + 1); // remount the uncontrolled fields empty for the next open
    }
  }
  const go = () => {
    if (!reason.trim() || !needed.trim()) return setError("Fill in both fields");
    setBusy(true);
    setError(null);
    submit(reason, needed).then(onClose, (e) => { setBusy(false); setError(msg(e)); });
  };
  return (
    <Sheet title={target ? `Block ${refOf(target, multi)}` : "Block"} open={number !== null} onOpenChange={(o) => { if (!o && !busy) onClose(); }} contentContainerStyle={{ gap: 16 }}>
        <Multiline key={`reason-${resets}`} label="Reason" onChange={setReason} />
        <Multiline key={`needed-${resets}`} label="Needed" onChange={setNeeded} />
        {error ? <InlineError text={error} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          <Btn kind="secondary" label="Cancel" a11y="Cancel" disabled={busy} onPress={onClose} />
          <Btn kind="accent" label={busy ? "Blocking…" : "Block"} a11y={target ? `Block issue ${refOf(target, multi)}` : "Block"} disabled={busy} onPress={go} />
        </View>
    </Sheet>
  );
}

// Shown when "Start now" finds an implementer run is already active for the issue.
// Offers to jump directly to its Paseo conversation, waiting briefly if the run is still queued or starting.
function AlreadyRunningDialog({ target, openAgent, onClose }: {
  target: AlreadyRunningTarget | null; openAgent?: (agentId: string) => void; onClose(): void;
}) {
  const { c } = useUi();
  const openApm = useContext(OpenApmContext);
  const engine = useContext(RepoEnginesContext).get(target?.repo.toLowerCase() ?? "") ?? null;
  const getRun = useRpc(runGet);
  const liveRun = target
    ? (target.run ? engine?.runs?.find((r) => r.run === target.run) : null) ?? activeImplementerRun(engine?.runs, target.issue)
    : null;
  const resolvedRun = liveRun?.run ?? target?.run ?? null;
  const resolvedState = liveRun?.state ?? target?.state ?? null;
  const resolvedAgentId = liveRun?.agentId ?? target?.agentId ?? null;
  const [waiting, setWaiting] = useState(false);
  const [fallbackNote, setFallbackNote] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const targetKey = target ? `${target.repo}\0${target.issue}\0${target.run ?? ""}` : null;

  // A new target starts clean (adjusted during render).
  const [seenTarget, setSeenTarget] = useState(targetKey);
  if (seenTarget !== targetKey) {
    setSeenTarget(targetKey);
    setWaiting(false);
    setFallbackNote(null);
  }
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [targetKey]);

  useEffect(() => {
    if (!target || !waiting || !resolvedAgentId) return;
    abortRef.current?.abort();
    abortRef.current = null;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reacts to the engine snapshot delivering the agent id: waiting must clear in the same pass that navigates away
    setWaiting(false);
    onClose();
    if (openAgent) openAgent(resolvedAgentId);
    else openApm(target.repo, resolvedRun ?? undefined);
  }, [target, waiting, resolvedAgentId, resolvedRun, openAgent, openApm, onClose]);

  const cancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setWaiting(false);
    onClose();
  };

  const openInApm = () => {
    if (!target) return;
    cancel();
    openApm(target.repo, resolvedRun ?? undefined);
  };

  const confirm = () => {
    if (!target || waiting) return;
    if (resolvedAgentId) {
      cancel();
      if (openAgent) openAgent(resolvedAgentId);
      else openApm(target.repo, resolvedRun ?? undefined);
      return;
    }
    if (!resolvedRun || !openAgent) {
      openInApm();
      return;
    }
    setWaiting(true);
    setFallbackNote(null);
    const ctl = new AbortController();
    abortRef.current = ctl;
    void waitForRunAgent({
      repo: target.repo,
      run: resolvedRun,
      initialState: resolvedState,
      getRun,
      signal: ctl.signal,
    }).then((res) => {
      if (ctl.signal.aborted || res.status === "aborted") return;
      abortRef.current = null;
      setWaiting(false);
      if (res.status === "ready") {
        onClose();
        openAgent(res.agentId);
      } else if (res.status === "ended") {
        setFallbackNote(`Run ${resolvedRun} ended (${res.state}) before creating an agent conversation.`);
      } else {
        setFallbackNote(
          `The agent conversation isn't ready yet${res.state ? ` (still ${res.state})` : ""}. Open the run in the APM panel to check its progress.`,
        );
      }
    });
  };

  return (
    <Sheet title="Implementer already running" open={!!target} onOpenChange={(o) => { if (!o) cancel(); }} contentContainerStyle={{ gap: 16 }}>
      {target ? (
        <>
          <Text style={{ fontSize: 14, lineHeight: 20, color: c.foreground }}>
            {alreadyRunningDescription(target.issue, resolvedState, resolvedRun)}
          </Text>
          {waiting ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <ActivityIndicator size="small" color={c.foregroundMuted} />
              <Text style={{ fontSize: 13, color: c.foregroundMuted }}>Waiting for agent conversation…</Text>
            </View>
          ) : null}
          {fallbackNote ? (
            <Text style={{ fontSize: 13, lineHeight: 18, color: c.foregroundMuted }}>{fallbackNote}</Text>
          ) : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Btn kind="secondary" label="Cancel" a11y="Cancel" onPress={cancel} />
            {fallbackNote ? (
              <Btn kind="primary" label="Open in APM" a11y={`Open run ${resolvedRun ?? ""} in APM panel`} onPress={openInApm} />
            ) : (
              <Btn kind="primary" label={waiting ? "Opening…" : "Open agent"} a11y={`Open agent for #${target.issue}`} disabled={waiting} onPress={confirm} />
            )}
          </View>
        </>
      ) : null}
    </Sheet>
  );
}

// Uncontrolled on purpose: inside a host Modal on native the content lives in a portal host that receives updates a
// render late, so a controlled `value` could overwrite newer typing (dropped characters, cursor jumps). Remount with
// a new `key` to reset it.
function Multiline({ label, initial, onChange, hideLabel, mono, minHeight = 88, autoFocus }: {
  label: string; initial?: string; onChange(v: string): void; hideLabel?: boolean; mono?: boolean; minHeight?: number; autoFocus?: boolean;
}) {
  const { c, compact } = useUi();
  return (
    <View style={{ gap: 6, alignSelf: "stretch" }}>
      {hideLabel ? null : <Text style={{ fontSize: 13, fontWeight: "500", color: c.foreground }}>{label}</Text>}
      <TextInput multiline defaultValue={initial} onChangeText={onChange} scrollEnabled accessibilityLabel={label} textAlignVertical="top" autoFocus={autoFocus}
        style={{ minHeight, padding: 12, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground,
          fontSize: mono ? 12 : compact ? 16 : 14, fontFamily: mono ? MONO : undefined }} />
    </View>
  );
}

function IssueCard(p: {
  issue: Issue; icon: { shape: StateShape; family: Family | null; label: string }; states: string[]; stage: string | null; working: boolean; blocked: boolean; moving: boolean; starting: boolean; togglingManual: boolean;
  prs: Pr[]; openAgent?: (agentId: string) => void;
  onMove(): void; onReady(): void; onStart(): void; onToggleManual(): void; onOpenBlocked(): void; onOpenReview(pr: Pr | null): void; onDragStart(): void; onDragEnd(): void;
}) {
  const { c, compact, multi } = useUi();
  const { issue, stage } = p;
  const highlight = useContext(HighlightContext);
  const openApm = useContext(OpenApmContext);
  const engine = useContext(RepoEnginesContext).get(issue.repo.toLowerCase()) ?? null;
  const liveAgentId = useLiveAgentId(issue);
  const action = issuePrimaryAction(issue, p.states, engine);
  const disabledReason = action?.kind === "start" ? action.disabledReason : null;
  const primaryDisabled = p.moving || p.starting || Boolean(disabledReason);
  const primaryLabel = action ? (action.kind === "start" && p.starting ? "Starting…" : action.label) : null;
  const primaryA11y = action
    ? disabledReason
      ? `${action.label} #${issue.number} disabled: ${disabledReason}`
      : `${action.label} #${issue.number}`
    : "";
  // The one emphasised control: what waits on the maintainer (Review, Answer) is filled, Triage's Ready is outlined, the rest is quiet.
  const emphasis = action?.kind === "review" || action?.kind === "review-design" || action?.kind === "answer" ? "filled" : action?.kind === "ready" ? "outline" : "quiet";
  const onPrimary = () => {
    if (!action || primaryDisabled) return;
    switch (action.kind) {
      case "ready":
        p.onReady();
        return;
      case "start":
        p.onStart();
        return;
      case "open-agent": {
        const run = workingRunForIssue(engine?.runs ?? [], issue.number);
        const targetAgentId = liveAgentId ?? (run && (LIVE_RUN_STATES as readonly string[]).includes(run.state) ? run.agentId : null);
        if (p.openAgent && targetAgentId) {
          p.openAgent(targetAgentId);
        } else {
          openApm(issue.repo, run?.run);
        }
        return;
      }
      case "review-design":
        p.onOpenReview(linkedPrForIssue(p.prs, issue.repo, issue.number, true));
        return;
      case "review":
        p.onOpenReview(linkedPrForIssue(p.prs, issue.repo, issue.number, false));
        return;
      case "answer":
        if (action.target === "blocked") p.onOpenBlocked();
        else openApm(issue.repo);
        return;
    }
  };
  const manualLabel = issue.manual ? "Hand back" : "Take over";
  const manualTitle = issue.manual ? "Hand back to APM" : "Take over manually";
  const quiet = { height: 24, paddingHorizontal: space[2], borderRadius: radius.control, flexDirection: "row", alignItems: "center", gap: 4 } as const;
  return (
    <Draggable id={keyOf(issue)} onStart={p.onDragStart} onEnd={p.onDragEnd}>
      <Card board outlined={highlight === keyOf(issue)}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space[2] }}>
          <View style={{ paddingTop: 2 }}><StateMark shape={p.icon.shape} family={p.icon.family} label={p.icon.label} /></View>
          <View style={{ flex: 1 }}><TitleLink title={issue.title} url={issue.url} label={`Open issue ${refOf(issue, multi)}`} /></View>
        </View>
        <IssueTags issue={issue} />
        {p.blocked ? <BlockedPreview issue={issue} onOpen={p.onOpenBlocked} /> : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2], minHeight: 24 }}>
          <Meta shrink label={`${refOf(issue, multi)}, updated ${age(issue.updatedAt)} ago`}>#{issue.number}</Meta>
          {stage ? <StageChip label={stage} /> : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", gap: compact ? 10 : space[2], marginLeft: "auto" }}>
            <AgentRow item={issue} refText={refOf(issue, multi)} activeOnly={!p.working} />
            <Press accessibilityRole="button" accessibilityLabel={`${manualTitle} #${issue.number}`} disabled={p.togglingManual} onPress={p.onToggleManual}
              title={manualTitle}
              hitSlop={compact ? 10 : 6}
              style={quiet}>
              <Icon name="Hand" size={12} color={c.foregroundMuted} />
              <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{p.togglingManual ? "Saving…" : manualLabel}</Text>
            </Press>
            {p.moving ? <Meta>Moving…</Meta> : (
              <Press accessibilityRole="button" accessibilityLabel={`Move #${issue.number}`} onPress={p.onMove}
                hitSlop={compact ? 10 : 6}
                style={{ ...quiet, gap: 2 }}>
                <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>Move</Text>
                <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
              </Press>
            )}
            {action && primaryLabel ? (
              <Press accessibilityRole="button" accessibilityLabel={primaryA11y} accessibilityState={{ disabled: primaryDisabled }}
                disabled={primaryDisabled} onPress={onPrimary} hitSlop={compact ? 6 : 4}
                title={disabledReason ?? undefined}
                style={{
                  height: compact ? 32 : 24, paddingHorizontal: compact ? space[3] : 10, borderRadius: radius.control, flexDirection: "row", alignItems: "center", justifyContent: "center",
                  backgroundColor: emphasis === "filled" ? c.foreground : "transparent",
                  borderWidth: emphasis === "outline" ? 1 : 0, borderColor: c.foregroundMuted,
                }}>
                <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: emphasis === "quiet" ? "500" : "600", color: emphasis === "filled" ? c.surface0 : c.foreground }}>{primaryLabel}</Text>
              </Press>
            ) : null}
          </View>
        </View>
        {disabledReason ? (
          <Text numberOfLines={2} style={{ fontSize: type.caption.fontSize, lineHeight: 15, color: c.foregroundMuted }}>{disabledReason}</Text>
        ) : null}
      </Card>
    </Draggable>
  );
}

// The tags under the title (docs/design.md "Design direction", Copy): only what changes how the maintainer reads the card,
// the two highest priorities and Design, then Manual. Size, issue type and the rest of the labels stay off the card.
function IssueTags({ issue }: { issue: Issue }) {
  const tags = [...issue.chips.shown, ...issue.chips.more].filter((x) => (x.kind === "priority" && x.emphasis !== null) || (x.kind === "mode" && x.text === "Design"));
  if (!issue.manual && !tags.length) return null;
  return (
    <View accessible accessibilityLabel={[...tags.map((x) => `${x.kind} ${x.text}`), ...(issue.manual ? ["Manual mode: maintainer-managed"] : [])].join(", ")}
      style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
      {issue.manual ? <ManualBadge /> : null}
      {tags.map((x) => <Chip key={`${x.kind}:${x.text}`} label={x.text} />)}
    </View>
  );
}

// Blocked card preview: what the issue is (first line of its body, muted), then what is needed. Opens the sheet.
function BlockedPreview({ issue, onOpen }: { issue: Issue; onOpen(): void }) {
  const { c, touch, multi } = useUi();
  const about = issue.context ? firstLine(issue.context) : "";
  return (
    <Press accessibilityRole="button" accessibilityLabel={`Blocked ${refOf(issue, multi)}: read and reply`} onPress={onOpen}
      style={{
        minHeight: touch ? 44 : 36, paddingLeft: 10, paddingRight: 4, borderLeftWidth: 2, borderColor: c.border, flexDirection: "row", alignItems: "center", gap: 6,
      }}>
      <View style={{ flex: 1, gap: 2 }}>
        {about ? <Text numberOfLines={1} style={{ fontSize: 12, lineHeight: 16, color: c.foregroundMuted }}>{about}</Text> : null}
        <Text numberOfLines={2} style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: issue.blocker ? c.foreground : c.foregroundMuted }}>
          {issue.blocker ? neededPreview(issue.blocker.body) : "No reason given"}
        </Text>
      </View>
      <Icon name="ChevronRight" size={14} color={c.foregroundMuted} />
    </Press>
  );
}

// The issue's opening for context, the full blocker comment, and two replies: "Reply" leaves the label to the
// repository's own automation, "Reply & unblock" also moves the card to the configured unblock state.
// Hooks stay out here: on native the Modal content renders in a portal host, where only UiContext is re-provided
// (by Sheet). The reply input is uncontrolled, so re-renders from background refreshes never write into it.
function BlockedSheet({ issue, onClose, setState }: {
  issue: Issue | null; onClose(): void; setState(v: { repo: string; number: number }, state: string | null): void;
}) {
  const { c, multi } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const comment = useRpc(commentIssue);
  // Per repository, from its .github/apm.yml (board.unblockTo).
  const unblockTo = issue?.unblockTo ?? null;
  const draft = useRef("");
  // What the input starts with when it remounts: the draft kept when the sheet closed, so the ref is never read in render.
  const [saved, setSaved] = useState("");
  const [hasText, setHasText] = useState(false);
  const [forKey, setForKey] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [resets, setResets] = useState(0); // bumped after a send, to remount the input empty
  // A draft survives an accidental dismiss of the same issue, not a switch to another.
  if (issue && keyOf(issue) !== forKey) {
    setForKey(keyOf(issue));
    setSaved("");
    setHasText(false);
    setMore(false);
  }
  useLayoutEffect(() => { draft.current = ""; }, [forKey]);
  // Keep the draft on every way the sheet closes (dismiss, a send, or the issue dropping out of the board data).
  const closed = !issue;
  useLayoutEffect(() => { if (closed) setSaved(draft.current); }, [closed]);
  type Vars = { repo: string; number: number; body: string; unblock: boolean; from: string | null };
  const mut = useMutation({
    mutationKey: ISSUE_REPLY,
    mutationFn: (v: Vars) => comment({ repo: v.repo, number: v.number, body: v.body, unblock: v.unblock }),
    onMutate: async (v) => {
      if (!v.unblock || !unblockTo) return;
      await qc.cancelQueries({ queryKey: ["apm", "issues"] });
      setState(v, unblockTo);
    },
    onError: (_e, v) => { if (v.unblock) setState(v, v.from); },
    onSuccess: ({ movedTo }) => {
      toast.show(movedTo ? `Replied and moved to ${movedTo}` : "Replied", { variant: "success" });
      draft.current = "";
      setSaved("");
      setHasText(false);
      setResets((n) => n + 1);
      onClose();
    },
    onSettled: () => refetchAfterLastWrite(qc),
  });
  const send = (unblock: boolean) => issue && mut.mutate({ repo: issue.repo, number: issue.number, body: draft.current, unblock, from: issue.state });
  const b = issue?.blocker;
  const long = !!issue?.context && (issue.context.length > 320 || issue.context.split("\n").length > 6);
  return (
    <Sheet title={issue ? `${issue.title} ${refOf(issue, multi)}` : "Blocked"} open={!!issue} contentContainerStyle={{ gap: 16 }}
      onOpenChange={(o) => { if (!o && !mut.isPending) { mut.reset(); onClose(); } }}>
      {issue ? (
        <>
          {issue.context ? (
            <View style={{ gap: 4 }}>
              <View style={{ maxHeight: long && !more ? 120 : undefined, overflow: "hidden" }}><Markdown>{issue.context}</Markdown></View>
              {long ? (
                <Pressable accessibilityRole="button" aria-expanded={more} onPress={() => setMore(!more)} hitSlop={10} style={{ alignSelf: "flex-start", minHeight: 24, justifyContent: "center" }}>
                  <Text style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted, textDecorationLine: "underline" }}>{more ? "Show less" : "Show more"}</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
          <View style={{ gap: 8, borderTopWidth: issue.context ? 1 : 0, borderColor: c.border, paddingTop: issue.context ? 16 : 0 }}>
            {b ? (
              <>
                <Meta label={`Blocked by ${b.author}, ${age(b.createdAt)} ago`}>Blocked by {b.author} · {age(b.createdAt)}</Meta>
                <Markdown>{b.body}</Markdown>
              </>
            ) : <Text style={{ fontSize: 13, color: c.foregroundMuted }}>No reason given</Text>}
          </View>
          <Pressable accessibilityRole="link" onPress={() => open(b?.url ?? issue.url)} hitSlop={8}
            style={{ flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", minHeight: 24 }}>
            <Text style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted, textDecorationLine: "underline" }}>Open on GitHub</Text>
            <Icon name="ExternalLink" size={12} color={c.foregroundMuted} />
          </Pressable>
          <Multiline key={`${forKey}-${resets}`} label="Reply" initial={saved} minHeight={128} autoFocus={Platform.OS === "web"}
            onChange={(v) => { draft.current = v; setHasText(!!v.trim()); }} />
          {mut.error ? <InlineError text={msg(mut.error)} /> : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
            <Btn kind="secondary" label={mut.isPending && !mut.variables?.unblock ? "Sending…" : "Reply"} a11y={`Reply on #${issue.number}`}
              disabled={mut.isPending || !hasText} onPress={() => send(false)} />
            {unblockTo ? (
              <Btn kind="primary" label={mut.isPending && mut.variables?.unblock ? "Sending…" : "Reply & unblock"} a11y={`Reply on #${issue.number} and move it to ${unblockTo}`}
                disabled={mut.isPending || !hasText} onPress={() => send(true)} />
            ) : null}
          </View>
        </>
      ) : null}
    </Sheet>
  );
}

/* ---------- Reviews: a list in sections, one row per PR, and a review sheet (docs/design.md 2.3, server/logic.ts prColumn) ---------- */

// The verifier's verdict on the head (its Verdict:* label), shown on code reviews: an icon and a word in the status
// color, so it never reads from color alone. None in a repository without verdict labels.
const VERDICTS = {
  pass: { icon: "ShieldCheck", color: "statusSuccess", text: "Pass", label: "Verification passed" },
  fail: { icon: "ShieldX", color: "statusDanger", text: "Fail", label: "Verification failed" },
  none: { icon: "Shield", color: "foregroundMuted", text: "None", label: "No verdict" },
} as const;
// Code reviews only: a design review (a draft, or an accepted design still labeled PendingDesign) has no verdict.
const verdictShown = (pr: Pr) => !pr.draft && pr.state !== "PendingDesign" && (pr.column === "review" || pr.column === "revise");
// The maintainer can act on it: any design review, and code reviews except their own PRs in a repository that does not approve them with a comment.
const canActOn = (pr: Pr) => pr.column === "review" && (pr.draft || !pr.mine || !!pr.selfApprove);

// Wide rows: the grid the header and every row share. Compact rows drop Agent and Updated.
const COL = { agent: 168, checks: 112, verdict: 96, updated: 52, action: 96 } as const;

function ReviewBoard({ q, openAgent }: { q: ReturnType<typeof usePrs>; openAgent?: (agentId: string) => void }) {
  const { c, compact, reduceMotion } = useUi();
  const prs = q.data?.prs ?? NO_PRS;
  const { focus: focusPr, consume } = useContext(FocusPrContext);
  const [sel, setSel] = useState<{ key: string; snapshot: Pr } | null>(null);
  // The row the sheet is on, as the list has it now; the last copy seen stands in when the PR leaves the list
  // (merged, or its repository failed to load). Then the sheet offers no action: the copy may be a stale head.
  const listed = sel ? prs.find((p) => keyOf(p) === sel.key) ?? null : null;
  const live = sel ? listed ?? sel.snapshot : null;
  // Keep the last copy seen (adjusted during render, as the list changes).
  if (listed && sel && listed !== sel.snapshot) setSel({ key: sel.key, snapshot: listed });
  // A focus request (Review on a Tasks card) opens its PR as soon as the list has it, then is consumed so coming
  // back to Reviews later does not open it again.
  const target = focusPr ? prs.find((p) => keyOf(p) === focusPr.key) ?? null : null;
  if (target && sel?.key !== keyOf(target)) setSel({ key: keyOf(target), snapshot: target });
  useEffect(() => {
    if (target) consume();
  }, [target, consume]);
  const sections = reviewSections(prs);
  const open = (pr: Pr) => setSel({ key: keyOf(pr), snapshot: pr });
  // Needs you: one source per repository, from the same cached feeds as Tasks. The engine chip scrolls to it.
  const repos = useContext(ReposContext);
  const engines = useContext(RepoEnginesContext);
  const sources = repos.map((repo) => { const e = engines.get(repo.toLowerCase()); return { repo, inbox: e?.inbox ?? null, status: e?.status ?? null, error: e?.inboxError ?? null }; });
  const prOf = (repo: string, n: number) => prs.find((x) => x.number === n && x.repo.toLowerCase() === repo.toLowerCase());
  const needs = useContext(OpenNeedsContext);
  const scroller = useRef<NativeScrollView | null>(null);
  const needsY = useRef(0);
  useEffect(() => {
    if (needs.nonce) scroller.current?.scrollTo({ y: needsY.current, animated: !reduceMotion });
  }, [needs.nonce, reduceMotion]);
  const pad = compact ? 12 : 16;
  let body: ReactNode;
  if (q.isLoading) body = <View style={{ padding: pad, gap: 8 }}><Skeleton /><Skeleton h={56} /><Skeleton h={56} /></View>;
  else if (!q.data) body = null;
  else if (!sections.length) {
    body = <Empty title="No pull requests" />;
  } else {
    body = (
      <>
        {compact ? null : <ReviewHeader />}
        {sections.map((s) => <ReviewSection key={s.key} title={s.title} items={s.items} onOpen={open} openAgent={openAgent} />)}
      </>
    );
  }
  const errors = q.data?.errors ?? [];
  return (
    <AgentsProvider items={prs} overseers={q.data?.overseers ?? NO_OVERSEERS} openAgent={openAgent}>
      <ScrollView ref={scroller} style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: 8, paddingBottom: 24, gap: 4 }}
        refreshControl={compact ? <RefreshControl refreshing={q.isRefetching && !q.isLoading} onRefresh={() => void q.refetch()} tintColor={c.foregroundMuted} /> : undefined}>
        {q.error ? <LoadError what="pull requests" error={q.error} onRetry={() => void q.refetch()} /> : null}
        {errors.map((e) => <Banner key={e.repo} text={`Couldn't load pull requests from ${e.repo}`} detail={e.message} onRetry={() => void q.refetch()} />)}
        <View onLayout={(e) => { needsY.current = e.nativeEvent.layout.y; }}>
          <NeedsYou sources={sources} openAgent={openAgent} canOpenReview={(repo, n) => !!prOf(repo, n)} onOpenReview={(repo, n) => { const pr = prOf(repo, n); if (pr) open(pr); }} />
        </View>
        {body}
      </ScrollView>
      {live ? <ReviewSheet key={sel!.key} pr={live} listed={!!listed} onClose={() => setSel(null)} /> : null}
    </AgentsProvider>
  );
}

function ReviewHeader() {
  const { c } = useUi();
  const head = (label: string, width?: number) => (
    <Text style={{ width, flex: width ? undefined : 1, fontSize: type.caption.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{label}</Text>
  );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[3], paddingHorizontal: space[3], paddingVertical: space[2], borderBottomWidth: 1, borderColor: c.border }}>
      <View style={{ width: 16 }} />
      {head("Pull request")}
      {head("Agent", COL.agent)}
      {head("Checks", COL.checks)}
      {head("Verifier", COL.verdict)}
      {head("Updated", COL.updated)}
      <View style={{ width: COL.action }} />
    </View>
  );
}

// A section folds on `glide` (opacity and a small slide, no height animation); its header names it with a count.
function ReviewSection({ title, items, onOpen, openAgent }: { title: string; items: Pr[]; onOpen(pr: Pr): void; openAgent?: (agentId: string) => void }) {
  const { c, reduceMotion } = useUi();
  const [open, setOpen] = useState(true);
  const enter = useEnter(open, { reduceMotion });
  const turn = useAnimatedValue(open ? 1 : 0);
  useEffect(() => {
    if (reduced("translate", reduceMotion)) turn.setValue(open ? 1 : 0);
    else springTo(turn, open ? 1 : 0, "snap");
  }, [open, reduceMotion, turn]);
  return (
    <View style={{ gap: 0 }}>
      <Press accessibilityRole="button" aria-expanded={open} accessibilityState={{ expanded: open }} accessibilityLabel={`${open ? "Collapse" : "Expand"} ${title}, ${items.length}`}
        onPress={() => setOpen(!open)} hitSlop={4}
        style={{ minHeight: 40, paddingHorizontal: space[3], marginTop: space[3], borderRadius: radius.control, flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Animated.View style={{ transform: [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ["-90deg", "0deg"] }) }] }}>
          <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
        </Animated.View>
        <Text accessibilityRole="header" style={{ fontSize: type.section.fontSize, lineHeight: type.section.lineHeight, fontWeight: type.section.fontWeight, color: c.foreground }}>{title}</Text>
        <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>{items.length}</Text>
      </Press>
      {enter.mounted ? (
        <Animated.View style={enter.style}>
          {items.map((pr) => <ReviewRow key={keyOf(pr)} pr={pr} onOpen={() => onOpen(pr)} openAgent={openAgent} />)}
        </Animated.View>
      ) : null}
    </View>
  );
}

const CHECK_WORD = { pass: "Passed", fail: "Failed", pending: "Running" } as const;

function ChecksChip({ pr }: { pr: Pr }) {
  const { c } = useUi();
  const check = CHECKS[pr.checks];
  if (!check) return null;
  return <Chip icon={check.icon} tone={c[check.color]} label={CHECK_WORD[pr.checks as keyof typeof CHECK_WORD]} />;
}

function VerdictChip({ pr }: { pr: Pr }) {
  const { c } = useUi();
  const v = pr.verdict && verdictShown(pr) ? VERDICTS[pr.verdict] : null;
  if (!v) return null;
  return <Chip icon={v.icon} tone={c[v.color]} label={v.text} />;
}

// One PR: state icon, #n and title, agent, checks, verifier, age and one action. Pressing the title opens the review sheet.
// A blocked PR takes the Blocked state's colors, whatever section it sits in.
function ReviewRow({ pr, onOpen, openAgent }: { pr: Pr; onOpen(): void; openAgent?: (agentId: string) => void }) {
  const toneFor = useTone();
  return <ToneScope t={pr.blocked ? toneFor(stateFamily(pr.state, pr.state)) : null}><ReviewRowBody pr={pr} onOpen={onOpen} openAgent={openAgent} /></ToneScope>;
}

function ReviewRowBody({ pr, onOpen, openAgent }: { pr: Pr; onOpen(): void; openAgent?: (agentId: string) => void }) {
  const { c, compact, multi, reduceMotion } = useUi();
  const enter = useEnter(true, { appear: true, reduceMotion });
  const highlight = useContext(HighlightContext);
  const liveAgentId = useLiveAgentId(pr);
  const ref = refOf(pr, multi);
  const stage = stageOf(pr);
  const acting = canActOn(pr);
  const agentOpen = !acting && pr.column !== "merge" && liveAgentId && openAgent ? () => openAgent(liveAgentId) : null;
  const progress = pr.progress ? { line: progressParts(pr.progress, { checks: pr.checks, verdict: pr.verdict }).join(" · "), detail: progressDetail(pr.progress) } : null;
  const icon = pr.blocked ? { name: "OctagonAlert", color: c.statusDanger }
    : pr.column === "review" ? { name: "CircleDot", color: c.statusSuccess }
    : pr.column === "merge" ? { name: "GitMerge", color: c.foregroundMuted }
    : { name: "CircleDashed", color: c.statusWarning };
  const action = acting ? (
    <Btn kind={pr.verdict === "pass" ? "primary" : "secondary"} label="Review" a11y={`Review PR ${ref}`} onPress={onOpen} />
  ) : agentOpen ? (
    <Btn kind="quiet" label="Open agent" a11y={`Open the agent on PR ${ref}`} onPress={agentOpen} />
  ) : (
    <Btn kind="quiet" label="Open" a11y={`Open PR ${ref}`} onPress={onOpen} />
  );
  const flags = (
    <>
      {pr.manual ? <ManualBadge /> : null}
      {stage ? <StageChip label={stage} /> : null}
      {pr.mine ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>Your PR</Text> : null}
      {pr.column === "review" && pr.changes ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>You requested changes</Text> : null}
    </>
  );
  const titleBlock = (
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
      <Press accessibilityRole="button" accessibilityLabel={`Open review of PR ${ref}: ${pr.title}`} onPress={onOpen} hover={false}
        title={progress?.detail || undefined}>
        <Text numberOfLines={compact ? 2 : 1} style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: type.title.fontWeight, color: c.foreground }}>
          <Text style={{ color: c.foregroundMuted, fontVariant: TABULAR }}>{ref}  </Text>{pr.title}
        </Text>
      </Press>
      {pr.blocked ? (
        <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: pr.blocker ? c.foreground : c.foregroundMuted }}>{pr.blocker ? neededPreview(pr.blocker) : "No reason given"}</Text>
      ) : progress ? (
        <Text accessibilityLabel={`Progress: ${progress.line}`} numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{progress.line}</Text>
      ) : null}
      {(pr.manual || stage || pr.mine || pr.changes) && compact ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>{flags}</View> : null}
    </View>
  );
  return (
    <Animated.View style={[enter.style, {
      borderBottomWidth: 1, borderColor: c.border, paddingHorizontal: space[3], paddingVertical: space[2], minHeight: compact ? 64 : 52,
      boxShadow: highlight === keyOf(pr) ? `inset 0 0 0 2px ${c.accent}` : undefined,
    }]}>
      {compact ? (
        <View style={{ gap: space[2] }}>
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space[2] }}>
            <View style={{ paddingTop: 2 }}><Icon name={icon.name} size={16} color={icon.color} /></View>
            {titleBlock}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 24 }}>
            <AgentRow item={pr} refText={ref} />
            <ChecksChip pr={pr} />
            <VerdictChip pr={pr} />
            <View style={{ marginLeft: "auto" }}>{action}</View>
          </View>
        </View>
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
          <Icon name={icon.name} size={16} color={icon.color} />
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space[2] }}>
            {titleBlock}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>{flags}</View>
          </View>
          <View style={{ width: COL.agent }}><AgentRow item={pr} refText={ref} /></View>
          <View style={{ width: COL.checks, flexDirection: "row" }}><ChecksChip pr={pr} /></View>
          <View style={{ width: COL.verdict, flexDirection: "row" }}><VerdictChip pr={pr} /></View>
          <Text accessibilityLabel={`Updated ${age(pr.updatedAt)} ago`} style={{ width: COL.updated, fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{age(pr.updatedAt)}</Text>
          <View style={{ width: COL.action, alignItems: "flex-end" }}>{action}</View>
        </View>
      )}
    </Animated.View>
  );
}

// The review sheet holds the one action, in two steps and pinned to the head commit: Approve on a code review, or
// Accept on a design review (marks the draft Ready for review). On your own PRs (GitHub forbids self-approval)
// Approve posts the repository's approve comment instead. Hooks stay out here, in the component that renders the Sheet.
function ReviewSheet({ pr, listed, onClose }: { pr: Pr; listed: boolean; onClose(): void }) {
  const selfApprove = pr.selfApprove ?? "";
  const { c, multi, reduceMotion } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const summarize = useRpc(prSummary);
  const toneFor = useTone();
  const approve = useRpc(approvePr);
  const approveOwn = useRpc(selfApprovePr);
  const accept = useRpc(acceptDesign);
  const manualToggle = useRpc(toggleManual);
  const setPrManual = (manual: boolean) =>
    qc.setQueryData<{ prs: Pr[]; errors: RepoError[]; overseers: { repo: string; agentId: string }[] }>(["apm", "prs"], (d) =>
      d && { ...d, prs: d.prs.map((x) => (keyOf(x) === keyOf(pr) ? { ...x, manual } : x)) });
  const manualMut = useMutation({
    mutationFn: (manual: boolean) => manualToggle({ repo: pr.repo, kind: "pr", number: pr.number, manual }),
    onMutate: async (manual) => {
      await qc.cancelQueries({ queryKey: ["apm", "prs"] });
      setPrManual(manual);
    },
    onSuccess: (_, manual) => toast.show(manual ? `Took over PR #${pr.number} manually` : `Handed PR #${pr.number} back to APM`, { variant: "success" }),
    onError: (e, manual) => {
      setPrManual(!manual);
      toast.error(`Couldn't ${manual ? "take over" : "hand back"} PR #${pr.number}. ${msg(e)}`);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["apm", "prs"] });
      void qc.invalidateQueries({ queryKey: ["apm", "issues"] });
    },
  });
  const own = pr.mine;
  const design = pr.draft;
  const [confirmSha, setConfirmSha] = useState<string | null>(null);
  // Set once the action went through: the sheet shows a settled check for a moment, then closes.
  const [done, setDone] = useState<string | null>(null);
  // A PR that dropped out of the list is shown as last seen, without an action: its head may have moved or it may be merged.
  const sum = useQuery({ queryKey: ["apm", "summary", pr.repo, pr.number, pr.headSha], queryFn: () => summarize({ repo: pr.repo, number: pr.number }) });
  const agents = usePrAgents(pr.repo, pr.number, true);
  const sha = sum.data?.headSha ?? pr.headSha;
  const activeSha = confirmSha ?? sha;
  // The action and commit are fixed when confirmed, so Retry repeats exactly that: after the refetch an accepted
  // design is no longer a draft, and Retry must not turn into Approve.
  const actKey = prActKey(pr.repo, pr.number);
  const mut = useMutation({
    mutationKey: actKey,
    mutationFn: ({ kind, headSha }: PrAct) => ({ accept, own: approveOwn, approve })[kind]({ repo: pr.repo, number: pr.number, headSha }),
    // The list shows the result at once and keeps showing it until the server does; a refusal drops it (client/prAction.ts).
    onMutate: ({ kind, headSha }: PrAct) => applied.add({ ...pr, headSha }, kind),
    onSuccess: (_, { kind }) => {
      const text = kind === "accept" ? `Accepted #${pr.number}, now ready for review` : kind === "own" ? `Commented ${selfApprove} on #${pr.number}` : `Approved #${pr.number}`;
      toast.show(text, { variant: "success" });
      setDone(text);
    },
    onError: (e) => {
      applied.drop(pr);
      if (isStale(e)) void qc.invalidateQueries({ queryKey: ["apm", "summary", pr.repo, pr.number] });
    },
    // The refetch brings the server's view; the list keeps showing the action until that view has caught up.
    onSettled: () => { setConfirmSha(null); void qc.invalidateQueries({ queryKey: ["apm", "prs"] }); },
  });
  // The failed action's error is read from the mutation cache, not from `mut`: the card moves columns while the action
  // is pending and remounts when it is rolled back, and a fresh useMutation there knows nothing of it. Only the newest
  // action counts, so a later success clears it; a refused action for an older head goes once the head moved on.
  const last = useMutationState({
    filters: { mutationKey: actKey },
    select: (m) => ({ status: m.state.status, error: m.state.error, variables: m.state.variables as PrAct | undefined }),
  }).at(-1);
  // Pending comes from the same place: after a refetch brings the card back to To review, the fresh `mut` is idle while
  // the first request still runs, and the buttons must not allow a second one.
  const pending = last?.status === "pending";
  // A card no longer in To review cannot retry: the refetch already moved it, so the error is not offered there.
  const failed = pr.column === "review" && last?.status === "error" && last.error && last.variables && (isStale(last.error) || last.variables.headSha === pr.headSha) ? { error: last.error, variables: last.variables } : null;
  // While the action runs the list already shows the PR as merging or ready, so the button stays for the "…ing" label.
  const canAct = (canActOn(pr) || pending) && listed;
  const confirming = canAct && confirmSha !== null;
  const confirm = approvalConfirmation(pr, activeSha);
  useEffect(() => {
    if (!confirming || confirm.warning || pending) return;
    const t = setTimeout(() => setConfirmSha(null), 5000);
    return () => clearTimeout(t);
  }, [confirming, confirm.warning, pending]);
  const stale = failed && isStale(failed.error);
  const verb = design ? "Accept" : "Approve";
  // The state pill is left out where the section already says it: PendingReview or PendingDesign in To review, and
  // Merging. A PR in To review on a passing verdict while still labeled Working shows that label, and a PR in
  // Agents revising shows whether it still waits on review or an agent is already revising it.
  const pill = pr.column === "working" || pr.column === "revise" || (pr.column === "review" && pr.state !== "PendingReview" && pr.state !== "PendingDesign") ? pr.state : null;
  // The pill takes its own state's tone, not the section's: a revised PR in To review still reads as Working.
  const pillTone = toneFor(stateFamily(pill, pr.blocked ? pill : null));
  const stage = stageOf(pr);
  // The confirm grows from the pressed button on `glide`: its notice enters with it, and the sheet settles on a check after success.
  const noticeShown = confirming && confirm.warning;
  const notice = useEnter(noticeShown, { reduceMotion });
  const settle = useAnimatedValue(0);
  useEffect(() => {
    if (done === null) return;
    if (reduced("scale", reduceMotion)) settle.setValue(1);
    else springTo(settle, 1, "pop");
    const t = setTimeout(onClose, reduceMotion ? 300 : 800);
    return () => clearTimeout(t);
  }, [done]); // eslint-disable-line react-hooks/exhaustive-deps -- runs once, when the action succeeded
  const facts: { label: string; value: ReactNode }[] = [
    { label: "Checks", value: <ChecksChip pr={pr} /> },
    ...(verdictShown(pr) ? [{ label: "Verifier", value: <VerdictChip pr={pr} /> }] : []),
    ...(sum.data ? [{ label: "Changes", value: <Text style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{sum.data.stats}</Text> }] : []),
  ];

  return (
    <Sheet title={`${pr.title} ${refOf(pr, multi)}`} open onOpenChange={(o) => { if (!o && !pending) onClose(); }} contentContainerStyle={{ gap: space[4] }}>
      {done !== null ? (
        <View accessibilityRole="alert" style={{ alignItems: "center", gap: space[2], paddingVertical: space[6] }}>
          <Animated.View style={{ transform: [{ scale: settle }], opacity: settle }}>
            <Icon name="CircleCheck" size={40} color={c.statusSuccess} />
          </Animated.View>
          <Text style={{ fontSize: type.title.fontSize, fontWeight: type.title.fontWeight, color: c.foreground }}>{done}</Text>
        </View>
      ) : (
        <>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2] }}>
            <AgentRow item={pr} refText={refOf(pr, multi)} />
            <Meta label={`by ${pr.author}, updated ${age(pr.updatedAt)} ago`}>{pr.author} · {age(pr.updatedAt)}</Meta>
            {pr.manual ? <ManualBadge /> : null}
            {stage ? <StageChip label={stage} /> : null}
            {pr.mine ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>Your PR</Text> : null}
            {pr.column === "review" && pr.changes ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>You requested changes</Text> : null}
            {pill ? (
              <View style={{ backgroundColor: pillTone?.chip ?? c.surface2, borderRadius: 4, paddingHorizontal: 6 }}>
                <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", lineHeight: 20, color: pillTone?.muted ?? c.foregroundMuted }}>{pill}</Text>
              </View>
            ) : null}
          </View>
          {pr.blocked ? (
            <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: pr.blocker ? c.foreground : c.foregroundMuted }}>
              {pr.blocker ? neededPreview(pr.blocker) : "No reason given"}
            </Text>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[4], padding: space[3], borderRadius: radius.card, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
            {facts.map((f) => (
              <View key={f.label} style={{ gap: 4, alignItems: "flex-start" }}>
                <Text style={{ fontSize: type.caption.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{f.label}</Text>
                {f.value}
              </View>
            ))}
          </View>
          {sum.data ? <Summary pr={pr} data={sum.data} agents={<PrAgents data={agents.data} />} />
            : sum.error ? <InlineError text="Couldn't load summary" onRetry={() => void sum.refetch()} />
            : <View style={{ gap: 8 }}><Skeleton h={56} /><Skeleton h={56} /></View>}
          {failed ? <InlineError text={stale ? (failed.variables.kind === "accept" ? STALE_DESIGN : STALE_HEAD) : msg(failed.error)} onRetry={stale ? undefined : () => mut.mutate(failed.variables)} /> : null}
          {notice.mounted && confirm.warning ? (
            <Animated.View accessibilityRole="alert" style={[notice.style, { backgroundColor: c.surface2, borderWidth: 1, borderColor: c.statusWarning, borderRadius: radius.control, paddingHorizontal: 10, paddingVertical: 8, gap: 4 }]}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon name="TriangleAlert" size={14} color={c.statusWarning} />
                <Text style={{ flex: 1, fontSize: type.meta.fontSize, fontWeight: "600", color: c.statusWarning }}>{confirm.notice}</Text>
              </View>
              <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>
                {confirm.comment ? <>Comments <Text style={{ fontFamily: MONO, color: c.foreground }}>{confirm.comment}</Text> on commit <Text style={{ fontFamily: MONO, color: c.foreground }}>{confirm.sha7}</Text></>
                  : <>Commit <Text style={{ fontFamily: MONO, color: c.foreground }}>{confirm.sha7}</Text></>}
              </Text>
            </Animated.View>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", gap: space[2] }}>
            {pending || confirming ? null : (
              <Btn kind="quiet" icon="Hand" disabled={manualMut.isPending}
                label={manualMut.isPending ? "Saving…" : pr.manual ? "Hand back to APM" : "Take over manually"}
                a11y={pr.manual ? `Hand PR #${pr.number} back to APM` : `Take over PR #${pr.number} manually`}
                onPress={() => manualMut.mutate(!pr.manual)} />
            )}
            {pending ? null : confirming ? <Btn kind="quiet" label="Cancel" a11y={design ? "Cancel accepting" : "Cancel approval"} onPress={() => setConfirmSha(null)} />
              : <Btn kind="secondary" icon="ExternalLink" label="Open on GitHub" a11y={`Open PR #${pr.number} on GitHub`} onPress={() => open(pr.url)} />}
            {canAct ? (
              <Btn kind={confirming || pending ? confirm.confirmKind : own ? "primary" : "secondary"} icon={confirming || pending ? undefined : "Check"} disabled={pending}
                a11y={confirming ? confirm.confirmA11y : design ? `Accept design PR #${pr.number}` : `Approve PR #${pr.number}`}
                label={pending ? { accept: "Accepting…", own: "Commenting…", approve: "Approving…" }[last!.variables!.kind]
                  : confirming ? (confirm.warning ? confirm.confirmLabel
                    : confirm.comment ? <>Comment <Text style={{ fontFamily: MONO }}>{confirm.comment}</Text></>
                    : <>{verb} <Text style={{ fontFamily: MONO }}>{confirm.sha7}</Text></>)
                  : verb}
                onPress={() => { if (confirmSha !== null) mut.mutate({ kind: confirm.actionKind, headSha: confirmSha }); else { clearActErrors(qc, actKey); setConfirmSha(sha); } }} />
            ) : null}
          </View>
        </>
      )}
    </Sheet>
  );
}

// A new confirmation starts clean: drop the earlier failed action of this PR from the mutation cache.
const clearActErrors = (qc: QueryClient, key: readonly unknown[]) => {
  const cache = qc.getMutationCache();
  for (const m of cache.findAll({ mutationKey: key })) if (m.state.status === "error") cache.remove(m);
};
const isStale = (e: unknown) => msg(e).includes(STALE_HEAD) || msg(e).includes(STALE_DESIGN);

const CHECKS: Record<Pr["checks"], { icon: string; color: "statusSuccess" | "statusDanger" | "statusWarning"; text: string } | null> = {
  pass: { icon: "CircleCheck", color: "statusSuccess", text: "Checks passed" },
  fail: { icon: "CircleX", color: "statusDanger", text: "Checks failed" },
  pending: { icon: "CircleDashed", color: "statusWarning", text: "Checks running" },
  none: null,
};

type SummaryData = { stats: string; checks: string[]; files: string[]; verdict: string | null; body: string };

function Summary({ pr, data, agents }: { pr: Pr; data: SummaryData; agents?: ReactNode }) {
  const { c } = useUi();
  const mono = { fontFamily: MONO, fontSize: 12 } as const;
  return (
    <>
      {data.verdict ? (
        <Section title="Latest verdict">
          <View style={{ paddingLeft: 10, borderLeftWidth: 2, borderColor: c.border }}><Markdown>{data.verdict}</Markdown></View>
        </Section>
      ) : null}
      {data.checks.length ? (
        <Section title="Checks">
          {data.checks.slice(0, 6).map((t, i) => <Text key={i} style={{ fontSize: 12, color: c.foreground }}>{t}</Text>)}
          {data.checks.length > 6 ? <MoreLink n={data.checks.length - 6} url={`${pr.url}/checks`} /> : null}
        </Section>
      ) : null}
      <Section title="Changes" trailing={<Text style={{ ...mono, color: c.foregroundMuted }}>{data.stats}</Text>}>
        {data.files.slice(0, 8).map((f) => <Text key={f} selectable style={{ ...mono, color: c.foreground }}>{f}</Text>)}
        {data.files.length > 8 ? <MoreLink n={data.files.length - 8} url={`${pr.url}/files`} /> : null}
      </Section>
      {data.body.trim() ? (
        <Section title="Description">
          <View style={{ maxHeight: 240, overflow: "hidden" }}><Markdown>{data.body}</Markdown></View>
        </Section>
      ) : null}
      {agents}
    </>
  );
}

function Section({ title, trailing, children }: { title: string; trailing?: ReactNode; children: ReactNode }) {
  const { c } = useUi();
  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
        <Text accessibilityRole="header" style={{ fontSize: 12, fontWeight: "600", color: c.foregroundMuted }}>{title}</Text>
        {trailing}
      </View>
      {children}
    </View>
  );
}

function MoreLink({ n, url }: { n: number; url: string }) {
  const { c } = useUi();
  return (
    <Pressable accessibilityRole="link" onPress={() => open(url)} style={{ alignSelf: "flex-start" }}>
      <Text style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted, textDecorationLine: "underline" }}>+{n} more</Text>
    </Pressable>
  );
}

/* ---------- Onboarding and Settings ---------- */

// Saves plugin settings after checking every repository is readable with this gh login.
function useSaveSettings(data: ConfigData) {
  const check = useRpc(checkRepos);
  return async (next: Settings) => {
    const { missing } = await check({ repos: next.repos, ghUser: next.ghUser, ghPath: next.ghPath });
    if (missing.length) throw new Error(`Repository not found, or you have no access: ${missing.join(", ")}`);
    await data.save(next);
  };
}

// The entrance plays on the first visit of an app session only.
let onboardingSeen = false;

function Onboarding({ data, onRetry }: { data: ConfigData; onRetry(): void }) {
  const { c, compact, reduceMotion } = useUi();
  const [first] = useState(() => !onboardingSeen);
  useEffect(() => { onboardingSeen = true; }, []);
  const enter = useEnter(true, { appear: first, reduceMotion });
  const toast = useToast();
  const qc = useQueryClient();
  const save = useSaveSettings(data);
  const [repos, setRepos] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const mut = useMutation({
    mutationFn: (next: Settings) => save(next),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["apm"] }),
    onError: (e) => setError(msg(e)),
  });
  const connect = () => {
    if (!repos.length) return setError("Choose a repository");
    const parsed = settingsSchema.safeParse({ ...data.settings, repos });
    if (!parsed.success) return setError("Use owner/name");
    setError(null);
    mut.mutate(parsed.data);
  };
  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingTop: compact ? 48 : 96, paddingHorizontal: 16, paddingBottom: 24 }}>
      <Animated.View style={[enter.style, { width: "100%", maxWidth: 420, alignSelf: "center", gap: 16 }]}>
        <ApmLockup width={168} />
        <Text accessibilityRole="header" style={{ fontSize: 20, fontWeight: "600", color: c.foreground }}>Choose a repository</Text>
        <View style={{ gap: 8 }}>
          <RepoField value={repos} invalid={!!error} tall onChange={(r) => { setRepos(r); setError(null); }} />
          {error ? <InlineError text={error} /> : null}
        </View>
        <Btn kind="accent" label={mut.isPending ? "Connecting…" : "Connect"} a11y="Connect repository" full disabled={!data.user || mut.isPending} onPress={connect} />
        {data.user ? <Identity user={data.user} />
          : data.error ? <Banner text={data.error} onRetry={onRetry} />
          : <GhBanner toast={toast} onRetry={onRetry} />}
      </Animated.View>
    </ScrollView>
  );
}

function Identity({ user }: { user: string }) {
  const { c } = useUi();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c.statusSuccess }} />
      <Text style={{ fontSize: 13, color: c.foregroundMuted }}>Acting as {user} via gh</Text>
    </View>
  );
}

const FIELDS = ["repos", "ghUser", "ghPath"] as const;
const WEBHOOK_FIELDS = ["host", "port", "path", "secret", "publicUrl"] as const;
const CHECKOUT_ERROR = "Check the checkout paths under Agent statistics";
type Field = (typeof FIELDS)[number];
type WebhookField = (typeof WEBHOOK_FIELDS)[number];
type WebhookErrors = Partial<Record<WebhookField, string>>;
type SettingsPane = "board" | "apm";

// Settings (docs/design.md 9.1): one view, two panes. Board is the plugin's own settings, saved together; APM is the run
// settings of one repository, saved per profile (ApmSettingsTab).
function SettingsView({ data, onRetry, pane, onPane, apmRepo, onApmRepo }: { data: ConfigData; onRetry(): void; pane: SettingsPane; onPane(p: SettingsPane): void; apmRepo: string; onApmRepo(r: string): void }) {
  const { c, compact } = useUi();
  const toast = useToast();
  const [picking, setPicking] = useState(false);
  const repos = data.settings.repos;
  const pad = compact ? space[3] : space[6];
  return (
    <View style={{ flex: 1 }}>
      <View style={{ width: "100%", maxWidth: 760 + pad * 2, alignSelf: "center", paddingHorizontal: pad, paddingTop: space[4], paddingBottom: space[2], gap: space[3] }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
          <Text accessibilityRole="header" style={{ flex: 1, fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground }}>Settings</Text>
          <View style={{ width: compact ? 180 : 200 }}>
            <Segmented a11y="Settings pane" value={pane} onChange={onPane} options={[{ value: "board", label: "Board" }, { value: "apm", label: "APM" }]} />
          </View>
        </View>
        {pane === "apm" && repos.length > 1 ? (
          <Press accessibilityRole="button" accessibilityLabel={`Repository: ${apmRepo}. Change`} onPress={() => setPicking(true)}
            style={{ alignSelf: "flex-start", minHeight: compact ? 44 : 32, paddingHorizontal: space[3], borderRadius: radius.control, borderWidth: 1, borderColor: c.border, flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{apmRepo}</Text>
            <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
          </Press>
        ) : null}
      </View>
      {/* Both panes stay mounted: switching panes must not drop an unsaved draft. */}
      <View style={{ flex: 1, display: pane === "board" ? "flex" : "none" }}><BoardSettings data={data} onRetry={onRetry} pad={pad} /></View>
      <View style={{ flex: 1, display: pane === "apm" ? "flex" : "none" }}><ApmSettingsTab key={apmRepo} repo={apmRepo} toast={toast} /></View>
      <Sheet title="Repository" open={picking} onOpenChange={setPicking} contentContainerStyle={{ padding: 8 }}>
        {repos.map((r) => <PickRow key={r} label={r} current={r === apmRepo} onPress={() => { setPicking(false); onApmRepo(r); }} />)}
      </Sheet>
    </View>
  );
}

// Plugin settings only. Workflow rules are each repository's shared .github/apm.example.yml, shown read-only below them.
// Save is off until something differs from what is saved; it shows Saving, then Saved, and the pane stays open.
function BoardSettings({ data, onRetry, pad }: { data: ConfigData; onRetry(): void; pad: number }) {
  const { c } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const save = useSaveSettings(data);
  const [ghUser, setGhUser] = useState(data.settings.ghUser);
  const [ghPath, setGhPath] = useState(data.settings.ghPath);
  const [repos, setRepos] = useState(data.settings.repos);
  const [requests, setRequests] = useState(data.settings.requests);
  const [webhook, setWebhook] = useState(data.settings.webhook);
  const [checkouts, setCheckouts] = useState(data.settings.statsCheckouts);
  // Bumped by Discard: the text fields are uncontrolled, so a new key shows the saved values again.
  const [gen, setGen] = useState(0);
  const [checkoutErrors, setCheckoutErrors] = useState<Record<string, string>>({});
  const checkPaths = useRpc(checkCheckouts);
  const [errors, setErrors] = useState<Partial<Record<Field | "other", string>>>({});
  const [webhookErrors, setWebhookErrors] = useState<WebhookErrors>({});
  const draft = { repos, ghUser, ghPath, requests, webhook, statsCheckouts: checkouts };
  const dirty = boardSettingsDirty(data.settings, draft);
  const mut = useMutation({
    // Checkout paths for agent statistics are checked first, like repositories (docs/design.md 8.6).
    mutationFn: async (next: Settings) => {
      const { errors: bad } = await checkPaths({ checkouts: next.statsCheckouts });
      setCheckoutErrors(bad);
      if (Object.keys(bad).length) throw new Error(CHECKOUT_ERROR);
      await save(next);
    },
    onSuccess: async (_, saved) => {
      // Saving normalizes (trimmed webhook text, no checkout paths of removed repositories, no duplicate repositories): show
      // what was stored, so the form is clean again and Save reads Saved.
      setGhUser(saved.ghUser);
      setGhPath(saved.ghPath);
      setRepos(saved.repos);
      setRequests(saved.requests);
      setWebhook(saved.webhook);
      setCheckouts(saved.statsCheckouts);
      setGen((g) => g + 1);
      // A new repository must not show the old one's cards while it loads: reset boards to their loading state.
      if (saved.repos.join() !== data.settings.repos.join()) {
        await Promise.all(["issues", "prs", "summary", "workflows", "stats"].map((k) => qc.resetQueries({ queryKey: ["apm", k] })));
      }
      await qc.invalidateQueries({ queryKey: ["apm"] });
      toast.show("Settings saved", { variant: "success" });
    },
    onError: (e) => setErrors(msg(e).includes("Repository not found") ? { repos: msg(e) } : { other: msg(e) }),
  });
  const saved = mut.isSuccess && !dirty;
  const submit = () => {
    const parsed = settingsSchema.safeParse({ ...data.settings, repos, ghUser, ghPath, requests, webhook, statsCheckouts: cleanCheckouts(checkouts, repos) });
    if (!parsed.success) {
      const next: typeof errors = {};
      const nextWebhook: WebhookErrors = {};
      for (const i of parsed.error.issues) {
        if (i.path[0] === "webhook") {
          const sub = WEBHOOK_FIELDS.find((f) => f === i.path[1]);
          if (sub) nextWebhook[sub] ??= i.message;
          else next.other ??= i.message;
        } else {
          next[FIELDS.find((f) => f === i.path[0]) ?? "other"] ??= i.message;
        }
      }
      setWebhookErrors(nextWebhook);
      return setErrors(next);
    }
    if (!parsed.data.repos.length) return setErrors({ repos: "Choose at least one repository" });
    setErrors({});
    setWebhookErrors({});
    mut.mutate(parsed.data);
  };
  const discard = () => {
    setGhUser(data.settings.ghUser);
    setGhPath(data.settings.ghPath);
    setRepos(data.settings.repos);
    setRequests(data.settings.requests);
    setWebhook(data.settings.webhook);
    setCheckouts(data.settings.statsCheckouts);
    setCheckoutErrors({});
    setErrors({});
    setWebhookErrors({});
    setGen((g) => g + 1);
    mut.reset();
  };
  return (
    <View style={{ flex: 1 }}>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[7] }}>
        <View style={{ width: "100%", maxWidth: 760, alignSelf: "center", gap: space[6] }}>
          {data.error ? <Banner text={data.error} onRetry={onRetry} /> : !data.user ? <GhBanner toast={toast} onRetry={onRetry} /> : null}
          <SettingGroup title="GitHub">
            <SettingRow label="Repositories" error={errors.repos}>
              <RepoField value={repos} invalid={!!errors.repos} onChange={setRepos} />
            </SettingRow>
            <SettingRow label="Signed in as">
              {data.user ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
                  <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c.statusSuccess }} />
                  <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{data.user}</Text>
                </View>
              ) : <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>Not signed in</Text>}
            </SettingRow>
            <SettingRow label="Account" error={errors.ghUser}>
              <SettingInput label="Account" value={ghUser} resetKey={gen} placeholder="Active gh account" invalid={!!errors.ghUser} onChangeText={setGhUser} />
            </SettingRow>
            <SettingRow label="gh path" error={errors.ghPath}>
              <SettingInput label="gh path" value={ghPath} resetKey={gen} placeholder="gh" invalid={!!errors.ghPath} onChangeText={setGhPath} />
            </SettingRow>
          </SettingGroup>
          <RequestSettings value={requests} onChange={setRequests} />
          <WebhookSettings value={webhook} saved={data.settings.webhook} repos={data.settings.repos} errors={webhookErrors} gen={gen} onChange={setWebhook} />
          <StatsSettings repos={repos} value={checkouts} errors={checkoutErrors} gen={gen} onChange={(v) => { setCheckouts(v); setCheckoutErrors({}); }} />
          <Workflows />
        </View>
      </ScrollView>
      <View style={{ borderTopWidth: 1, borderColor: c.border, backgroundColor: c.surface1, paddingHorizontal: pad, paddingVertical: space[3] }}>
        <View style={{ width: "100%", maxWidth: 760, alignSelf: "center", flexDirection: "row", alignItems: "center", gap: space[2] }}>
          <View style={{ flex: 1, minWidth: 0 }}>{errors.other ? <InlineError text={errors.other} /> : null}</View>
          <Btn kind="quiet" label="Discard" a11y="Discard the changes" disabled={!dirty || mut.isPending} onPress={discard} />
          <Btn kind="accent" label={mut.isPending ? "Saving" : saved ? "Saved" : "Save"} icon={mut.isPending ? undefined : saved ? "Check" : undefined} a11y="Save settings" disabled={!dirty || mut.isPending} onPress={submit} />
        </View>
      </View>
    </View>
  );
}

// GitHub webhooks: where the listener on this host binds, the signing secret, and whether GitHub has reached it.
function WebhookSettings({ value, saved, repos, errors, gen, onChange }: {
  value: Settings["webhook"]; saved: Settings["webhook"]; repos: string[]; errors: WebhookErrors; gen: number; onChange(v: Settings["webhook"]): void;
}) {
  const { c } = useUi();
  const toast = useToast();
  const read = useRpc(webhookStatus);
  const newSecret = useRpc(webhookNewSecret);
  const q = useQuery({ queryKey: ["apm", "webhook-status"], queryFn: () => read({}), refetchInterval: 5_000 });
  const s = q.data;
  // Bumped by Generate: the inputs are uncontrolled, so a new key remounts the Secret field with the new value.
  const [nonce, setNonce] = useState(0);
  // Replacing a saved secret breaks the GitHub webhook that still signs with the old one (its deliveries get 401): ask once, in place.
  const [sure, setSure] = useState(false);
  const fresh = (patch: Partial<Settings["webhook"]>) => onChange({ ...value, ...patch });
  const copy = (text: string) => void copyText(text).then(() => toast.show("Copied"), () => toast.error("Couldn't copy"));
  const generate = useMutation({
    mutationFn: () => newSecret({}),
    onSuccess: ({ secret }) => { fresh({ secret }); setNonce((n) => n + 1); setSure(false); },
    onError: (e) => toast.error(`Couldn't generate a secret. ${msg(e)}`),
  });
  const dirty = webhookDirty(saved, value);
  const state = !s ? "…" : s.error ? s.error : s.listening ? `Listening on ${s.address}` : "Not listening";
  const noSetup = !saved.publicUrl ? "Set and save the public URL first" : !saved.secret ? "Set and save a secret first" : dirty ? "Save your changes first" : null;
  const key = `${gen}:${nonce}`;
  const note = (t: string) => <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{t}</Text>;
  return (
    <SettingGroup title="Live updates">
      <SettingRow label="Live updates" inline>
        <Switch label="Live updates" value={value.enabled} onValueChange={(v) => fresh({ enabled: v })} />
      </SettingRow>
      <SettingRow label="Listen address" error={errors.host}>
        <SettingInput label="Listen address" value={value.host} resetKey={gen} placeholder="127.0.0.1" invalid={!!errors.host} onChangeText={(v) => fresh({ host: v })} />
      </SettingRow>
      <SettingRow label="Port" error={errors.port}>
        <SettingInput label="Port" value={String(value.port)} resetKey={gen} placeholder="8787" invalid={!!errors.port} onChangeText={(v) => fresh({ port: Number(v) || 0 })} />
      </SettingRow>
      <SettingRow label="Path" error={errors.path}>
        <SettingInput label="Path" value={value.path} resetKey={gen} placeholder="/apm/webhook" invalid={!!errors.path} onChangeText={(v) => fresh({ path: v })} />
      </SettingRow>
      <SettingRow label="Public URL" error={errors.publicUrl}>
        <SettingInput label="Public URL" value={value.publicUrl} resetKey={gen} placeholder="https://proxy.example.com/apm/webhook" invalid={!!errors.publicUrl} onChangeText={(v) => fresh({ publicUrl: v })} />
      </SettingRow>
      <SettingRow label="Secret" error={errors.secret}>
        <SettingInput label="Secret" value={value.secret} resetKey={key} secure placeholder="The same secret you give GitHub" invalid={!!errors.secret} onChangeText={(v) => fresh({ secret: v })} />
      </SettingRow>
      <SettingRow label="Secret actions" note={sure ? note("Change the secret of the existing GitHub webhook too, or its deliveries get 401.") : null}>
        <View style={{ flexDirection: "row", gap: space[2] }}>
          <Btn kind={sure ? "warning" : "secondary"} label={generate.isPending ? "Generating…" : sure ? "Replace secret" : "Generate"} a11y={sure ? "Replace the saved secret with a new one" : "Generate a new secret"} disabled={generate.isPending}
            onPress={() => { if (saved.secret && !sure) return setSure(true); generate.mutate(); }} />
          {sure ? <Btn kind="quiet" label="Cancel" a11y="Keep the saved secret" onPress={() => setSure(false)} /> : null}
          <Btn kind="secondary" label="Copy" a11y="Copy the secret" disabled={!value.secret} onPress={() => copy(value.secret)} />
        </View>
      </SettingRow>
      <SettingRow label="Notifications" inline>
        <Switch label="Webhook notifications" value={value.notify} onValueChange={(v) => fresh({ notify: v })} />
      </SettingRow>
      <SettingRow label="Status">
        <Text style={{ flexShrink: 1, fontSize: type.body.fontSize, color: s?.error ? c.statusDanger : c.foregroundMuted }}>{state}</Text>
      </SettingRow>
      {s?.listening ? repos.map((repo) => {
        const last = s.repos.find((r) => r.repo === repo)?.lastDelivery ?? null;
        return (
          <SettingRow key={repo} label={repo} note={noSetup ? note(noSetup) : null}>
            <View style={{ alignItems: "flex-start", gap: 6 }}>
              <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{last ? `Live · last delivery ${age(new Date(last).toISOString())} ago` : "No delivery yet"}</Text>
              <Btn kind="secondary" label="Copy setup command" a11y={`Copy the GitHub webhook setup command for ${repo}`} disabled={!!noSetup}
                onPress={() => copy(webhookSetupCommand(repo, saved.publicUrl, saved.secret))} />
            </View>
          </SettingRow>
        );
      }) : null}
    </SettingGroup>
  );
}

// New request (docs/design.md 6.9): which agent drafts issues on this host, and with which model.
function RequestSettings({ value, onChange }: { value: Settings["requests"]; onChange(v: Settings["requests"]): void }) {
  const { c } = useUi();
  const list = useRpc(requestProviders);
  const [picking, setPicking] = useState<"provider" | "model" | null>(null);
  const q = useQuery({ queryKey: ["apm", "request-providers", value.provider], queryFn: () => list({ provider: value.provider || undefined }) });
  const providers = q.data?.providers ?? [];
  const shown = value.provider || q.data?.current || "";
  const label = (id: string) => providers.find((x) => x.id === id)?.label ?? id;
  const modelLabel = value.model ? q.data?.models.find((m) => m.id === value.model)?.label ?? value.model : "Provider default";
  const text = (t: string, muted?: boolean) => <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.body.fontSize, color: muted ? c.foregroundMuted : c.foreground }}>{t}</Text>;
  return (
    <>
      <SettingGroup title="Requests">
        <SettingRow label="Drafting agent" error={q.error ? `Couldn't list the host's agents: ${msg(q.error)}` : null}>
          <Btn kind="secondary" label={q.isLoading ? "…" : shown ? label(shown) : "None available"} iconRight="ChevronDown" a11y="Choose the drafting agent" onPress={() => setPicking("provider")} />
        </SettingRow>
        <SettingRow label="Model">
          <Btn kind="secondary" label={modelLabel} iconRight="ChevronDown" a11y="Choose the drafting model" disabled={!shown} onPress={() => setPicking("model")} />
        </SettingRow>
      </SettingGroup>
      <Sheet title={picking === "model" ? "Model" : "Drafting agent"} open={!!picking} onOpenChange={(o) => { if (!o) setPicking(null); }} contentContainerStyle={{ padding: 8 }}>
        {picking === "provider" ? providers.map((x) => (
          <PickRow key={x.id} label={x.label} current={x.id === shown} disabled={!x.available || !x.mode}
            detail={!x.available ? text("Not available", true) : !x.mode ? text("No restricted mode", true) : null}
            onPress={() => { onChange({ provider: x.id, model: "" }); setPicking(null); }} />
        )) : [
          <PickRow key="" label="Provider default" current={!value.model} onPress={() => { onChange({ provider: shown, model: "" }); setPicking(null); }} />,
          ...(q.data?.models ?? []).map((m) => (
            <PickRow key={m.id} label={m.label} current={m.id === value.model} onPress={() => { onChange({ provider: shown, model: m.id }); setPicking(null); }} />
          )),
        ]}
      </Sheet>
    </>
  );
}

// Read-only: the workflow values in effect per repository, and where they come from.
function Workflows() {
  const { c } = useUi();
  const fetch = useRpc(repoWorkflows);
  const fetchFormats = useRpc(repoFormats);
  const q = useQuery({ queryKey: ["apm", "workflows"], queryFn: () => fetch({}) });
  const formats = useQuery({ queryKey: ["apm", "workflows", "formats"], queryFn: () => fetchFormats({}) });
  const value = (text: string) => <Text selectable style={{ flexShrink: 1, fontSize: type.body.fontSize, color: c.foreground, fontFamily: MONO }}>{text}</Text>;
  const note = (t: string) => <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{t}</Text>;
  if (q.isLoading) return <Skeleton h={56} />;
  if (!q.data) return <LoadError what="the workflow files" error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <>
      {q.data.workflows.map((w) => {
        const f = formats.data?.formats.find((x) => x.repo === w.repo);
        const source = f ? (f.source === "repository" ? ".github/ISSUE_TEMPLATE" : "the kit's forms") : undefined;
        return (
          <SettingGroup key={w.repo} title={q.data.workflows.length > 1 ? `Workflow · ${w.repo}` : "Workflow"}>
            <SettingRow label="File" error={w.error} trailing={w.file ? <Btn kind="secondary" label="Open" a11y={`Open ${w.file} of ${w.repo}`} onPress={() => open(w.url)} /> : null}>
              {value(w.file ?? "Not configured, using defaults")}
            </SettingRow>
            <SettingRow label="States">{value(w.workflow.stateLabels.join(", "))}</SettingRow>
            <SettingRow label="Unblock to">{value(unblockTarget(w.workflow) ?? "None")}</SettingRow>
            <SettingRow label="Approve own PRs with">{value(w.workflow.selfApprove || "Off")}</SettingRow>
            <SettingRow label="Verdict pattern">{value(w.workflow.verdictPattern)}</SettingRow>
            <SettingRow label="Issue formats" error={f?.error} note={source ? note(`From ${source}`) : null}>
              {value(f ? f.names.join(", ") || "None" : formats.isLoading ? "…" : "Unknown")}
            </SettingRow>
            <SettingRow label="New requests land in" note={w.workflow.intake.state === "Backlog" ? note("Agents may pick these up without a review") : null}>
              {value(w.workflow.intake.state)}
            </SettingRow>
            <SettingRow label="Issue language">{value(w.workflow.intake.language || "Same as the request")}</SettingRow>
          </SettingGroup>
        );
      })}
    </>
  );
}

/* ---------- Repository picker: a field that opens a searchable host Modal list ---------- */

function RepoField({ value, invalid, tall, onChange }: { value: string[]; invalid?: boolean; tall?: boolean; onChange(repos: string[]): void }) {
  const { c, compact, touch } = useUi();
  const [open, setOpen] = useState(false);
  const text = value.length === 0 ? "owner/name" : value.length === 1 ? value[0] : `${value.length} repositories`;
  return (
    <>
      <Press accessibilityRole="button" accessibilityLabel={value.length ? `Repositories: ${value.join(", ")}. Change` : "Choose repositories"} onPress={() => setOpen(true)}
        style={{
          minHeight: tall || touch ? 44 : 36, paddingHorizontal: 12,
          // Full width on the first-run screen; in a settings row it may shrink so a 320px screen never scrolls sideways.
          ...(tall || compact ? { alignSelf: "stretch" as const } : { width: 240, flexShrink: 1, maxWidth: "100%" as const }),
          borderRadius: 6, borderWidth: 1, flexDirection: "row", alignItems: "center", gap: 8,
          borderColor: invalid ? c.statusDanger : c.border, backgroundColor: c.surface0,
        }}>
        <Text numberOfLines={1} style={{ flex: 1, fontSize: 14, color: value.length ? c.foreground : c.foregroundMuted }}>{text}</Text>
        <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
      </Press>
      <RepoPicker open={open} selected={value} onClose={() => setOpen(false)} onDone={(list) => { setOpen(false); onChange(list); }} />
    </>
  );
}

const PICKER_ROWS = 50;
const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// Multi-select. Changes apply only on Done; dismissing the sheet keeps the previous selection.
function RepoPicker({ open, selected, onClose, onDone }: { open: boolean; selected: string[]; onClose(): void; onDone(repos: string[]): void }) {
  const { c, compact, touch } = useUi();
  const toast = useToast();
  const list = useRpc(listRepos);
  const q = useQuery({ queryKey: ["apm", "repos"], queryFn: () => list({}), enabled: open, staleTime: 5 * 60_000 });
  // Uncontrolled like Multiline (see there): `search` only filters the list and never feeds back into the input.
  const [search, setSearch] = useState("");
  const [searchKey, setSearchKey] = useState(0); // bumped on close only; while open, clear() keeps focus
  const searchRef = useRef<NativeTextInput>(null);
  const [sel, setSel] = useState<string[]>(selected);
  // Reset only when the sheet opens or closes (adjusted during render).
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) setSel(selected);
    else { setSearch(""); setSearchKey((n) => n + 1); }
  }
  const typed = search.trim();
  const repos = q.data?.repos ?? [];
  const toggle = (name: string) => setSel((s) => (s.includes(name) ? s.filter((x) => x !== name) : [...s, name]));
  // Repositories typed by hand are not in gh's list; keep them visible while selected.
  const extra = sel.filter((n) => !repos.some((r) => r.name === n) && matchesRepo(n, typed));
  const hits = repos.filter((r) => matchesRepo(r.name, typed));
  const shown = hits.slice(0, PICKER_ROWS);
  const known = (n: string) => repos.some((r) => sameRepo(r.name, n)) || sel.some((x) => sameRepo(x, n));
  const manual = typed !== "" && repoName.safeParse(typed).success && !known(typed);
  const add = (name: string) => {
    setSel((s) => (s.includes(name) ? s : [...s, name]));
    setSearch("");
    searchRef.current?.clear();
  };
  const submit = () => {
    const name = enterChoice([...extra, ...hits.map((r) => r.name)], typed, manual);
    if (name) add(name);
  };
  return (
    <Sheet title="Choose repositories" open={open} onOpenChange={(o) => { if (!o) onClose(); }} contentContainerStyle={{ padding: 8, gap: 0 }}>
      <View style={{ padding: 8, gap: 8 }}>
        <TextInput key={searchKey} ref={searchRef} defaultValue="" onChangeText={setSearch} onSubmitEditing={submit} placeholder="Search or type owner/name" accessibilityLabel="Search repositories"
          placeholderTextColor={c.foregroundMuted} autoCapitalize="none" autoCorrect={false} autoFocus={!touch} returnKeyType="done"
          style={{ height: 44, paddingHorizontal: 12, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground, fontSize: compact ? 16 : 14 }} />
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text aria-live="polite" style={{ flex: 1, fontSize: 13, color: c.foregroundMuted, fontVariant: TABULAR }}>{sel.length} selected</Text>
          <Btn kind="accent" label="Done" a11y={`Done, ${sel.length} selected`} disabled={!sel.length} onPress={() => onDone(sel)} />
        </View>
      </View>
      {manual ? <PickRow label={`Add ${typed}`} current={false} onPress={() => add(typed)} /> : null}
      {extra.map((n) => <CheckRow key={n} label={n} checked onPress={() => toggle(n)} />)}
      {q.isLoading ? (
        <View style={{ padding: 16, gap: 8 }}><Skeleton h={56} /><Skeleton h={56} /></View>
      ) : q.error ? (
        <View style={{ padding: 8 }}>
          {signedOut(q.error) ? <GhBanner toast={toast} /> : <InlineError text="Couldn't load repositories" onRetry={() => void q.refetch()} />}
        </View>
      ) : !hits.length && !manual && !extra.length ? (
        <Text style={{ padding: 16, textAlign: "center", fontSize: 13, color: c.foregroundMuted }}>{repos.length ? "No matching repositories" : "No repositories"}</Text>
      ) : shown.map((r) => (
        <CheckRow key={r.name} label={r.name} checked={sel.includes(r.name)} onPress={() => toggle(r.name)}
          detail={r.private ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="Lock" size={12} color={c.foregroundMuted} />
              <Text style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted }}>Private</Text>
            </View>
          ) : null} />
      ))}
      {hits.length > shown.length ? (
        <Text style={{ padding: 16, fontSize: 12, color: c.foregroundMuted }}>{hits.length - shown.length} more. Type to narrow the list.</Text>
      ) : null}
    </Sheet>
  );
}

// A toggle row: the box icon's shape (empty or checked) carries the state, not color.
function CheckRow({ label, checked, onPress, detail }: { label: string; checked: boolean; onPress(): void; detail?: ReactNode }) {
  const { c, compact } = useUi();
  return (
    <Press accessibilityRole="checkbox" aria-checked={checked} accessibilityLabel={label} onPress={onPress}
      style={{
        minHeight: compact ? 52 : 44, paddingHorizontal: space[4], borderRadius: radius.control, flexDirection: "row", alignItems: "center", gap: space[3],
      }}>
      <Icon name={checked ? "SquareCheck" : "Square"} size={18} color={checked ? c.foreground : c.foregroundMuted} />
      <Text numberOfLines={1} style={{ flex: 1, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "500", color: c.foreground }}>{label}</Text>
      {detail}
    </Press>
  );
}

/* ---------- Board layout: columns side by side (wide) or one column with a pill switcher (compact) ---------- */

// A column across every lane. has(repo): the column is a state of that repository's workflow (default: yes).
// target(repo) and zone(repo, …): the drop highlight and the drop zone, per lane, since a card only moves inside its
// own repository.
// family: the column's state color family (client/tint.ts), null for a neutral column; its cells take that tone in
// every lane.
type Col<T> = {
  key: string; title: string; items: T[]; family: Family | null;
  // name: the state label when the title is its plain name (shown as the tooltip); shape: the state icon's shape.
  name?: string; shape?: StateShape;
  has?(repo: string): boolean; target?(repo: string): boolean; zone?(repo: string, children: ReactNode): ReactNode;
};
type BoardQuery = { isLoading: boolean; isRefetching: boolean; error: unknown; data: { errors: RepoError[] } | undefined; refetch(): unknown };

const GAP = 16;

// Repository lanes (docs/design.md section 7): columns across, one lane per repository down, each with its overseer.
// Wide: one board that scrolls both ways; the column headers stick to the top and each lane header to the left edge.
// Compact: one column at a time (pill switcher), split into a section per repository.
function Board<T extends { repo: string; number: number }>(p: {
  cols: Col<T>[]; width: number; noun: string; query: BoardQuery; picked?: string; onPick(k: string): void; render(t: T): ReactNode;
  // Shown instead of the columns when the read succeeded and no repository has an item.
  empty?: ReactNode;
  // A Move-sheet move landed in this column (a new object per move): the wide board scrolls to it when it is off screen.
  reveal?: { col: string };
}) {
  const ui = useUi();
  const { c, compact } = ui;
  const repos = useContext(ReposContext);
  const { canvas, card } = boardSurfaces(ui.base);
  // Text that sits on the canvas itself (headers, counts, notes) reads at 4.5:1 on the canvas and the card.
  const muted = mutedOn(c.foregroundMuted, c.foreground, [canvas, card]);
  // One step off the canvas, for what hovers or is dropped on it: surface2 is the canvas itself in a light theme.
  const step = hoverStep(canvas, c.foreground, 0.07) ?? c.surface2;
  const q = p.query;
  const loading = q.isLoading;
  const lanes = useCollapsed();
  const openApm = useContext(OpenApmContext);
  const needs = useContext(OpenNeedsContext);
  const scrollX = useAnimatedValue(0);
  const single = repos.length === 1;
  // Compact shows one column; its cards come and go with presence, and picking another pill starts the list over.
  const sel = p.cols.find((col) => col.key === p.picked) ?? p.cols[0];
  const compactCards = usePresence(compact && sel && !loading ? sel.items : NO_CARDS as T[], keyOf, loading || !compact, `${compact}:${sel?.key ?? ""}`);
  // A card removed while its lane is collapsed is never rendered, so nothing would end its exit: drop it now, and it
  // does not reappear when the lane opens.
  const { shown: compactShown, gone: compactGone } = compactCards;
  useEffect(() => {
    for (const e of compactShown) if (e.leaving && repos.length > 1 && lanes.isCollapsed(e.item.repo)) compactGone(e.key);
  }, [compactShown, compactGone, lanes, repos.length]);
  // Cells that have a card travelling through them are raised, so the card is not painted under the columns it crosses.
  const [flying, setFlying] = useState<Record<string, number>>({});
  const fly = useCallback((cell: string, on: boolean) => setFlying((f) => ({ ...f, [cell]: Math.max(0, (f[cell] ?? 0) + (on ? 1 : -1)) })), []);
  // The wide board scrolls sideways to a column a Move-sheet move landed in, when that column is off screen.
  const { scrollTo: flowScroll, notify: flowNotify } = useFlowScroll(ui.reduceMotion);
  const wideRef = useRef<NativeScrollView>(null);
  const [wideView] = useState(() => ({ x: 0, width: 0 })); // a mutable record read in events and effects, never in render
  const trackX = useCallback((e: unknown) => {
    wideView.x = (e as { nativeEvent: { contentOffset: { x: number } } }).nativeEvent.contentOffset.x;
    flowNotify(wideView.x);
  }, [wideView, flowNotify]);
  const onWideScroll = useMemo(() => Animated.event([{ nativeEvent: { contentOffset: { x: scrollX } } }], { useNativeDriver: Platform.OS !== "web", listener: trackX }), [scrollX, trackX]);
  useEffect(() => {
    if (!p.reveal || compact) return;
    const i = p.cols.findIndex((col) => col.key === p.reveal!.col);
    if (i < 0) return;
    const left = i * (p.width + GAP), { x, width } = wideView;
    if (width > 0 && (left < x || left + p.width + 32 > x + width)) flowScroll(wideRef.current, Math.max(0, left), x);
  }, [p.reveal]); // eslint-disable-line react-hooks/exhaustive-deps -- only a new Move-sheet move scrolls
  const repoErrors = q.data?.errors ?? [];
  // Errors of a repository sit in its lane; any other (none expected) stays above the board.
  const stray = repoErrors.filter((e) => !repos.includes(e.repo));
  const top = q.error || stray.length ? (
    <View style={{ padding: compact ? 12 : 16, paddingBottom: 0, gap: 8 }}>
      {q.error ? <LoadError what={p.noun} error={q.error} onRetry={() => void q.refetch()} /> : null}
      {stray.map((e) => <Banner key={e.repo} text={`Couldn't load ${p.noun} from ${e.repo}`} detail={e.message} onRetry={() => void q.refetch()} />)}
    </View>
  ) : null;
  if (!q.data && !loading) return top;
  if (p.empty && q.data && !q.error && !repoErrors.length && p.cols.every((col) => !col.items.length)) {
    return <View style={{ flex: 1, backgroundColor: canvas }}><ScrollView contentContainerStyle={{ padding: compact ? 12 : 16 }}>{p.empty}</ScrollView></View>;
  }
  const count = (col: Col<T>) => (loading ? "–" : String(col.items.length));
  const inLane = (col: Col<T>, repo: string) => col.items.filter((t) => t.repo === repo);
  const has = (col: Col<T>, repo: string) => col.has?.(repo) ?? true;
  const laneTotal = (repo: string) => p.cols.reduce((n, col) => n + inLane(col, repo).length, 0);
  const chip = (repo: string) => (single ? null : <EngineChip repo={repo} onOpen={() => openApm(repo)} onOpenNeeds={needs.open} />);
  const errorsOf = (repo: string) => repoErrors.filter((e) => e.repo === repo).map((e, i) => (
    <Banner key={i} text={`Couldn't load ${p.noun} from ${repo}`} detail={e.message} onRetry={() => void q.refetch()} />
  ));
  const toggle = (repo: string, shut: boolean, size: number) => single ? null : (
    <Press accessibilityRole="button" aria-expanded={!shut} accessibilityState={{ expanded: !shut }} accessibilityLabel={`${shut ? "Expand" : "Collapse"} ${repo}`} onPress={() => lanes.toggle(repo)}
      hitSlop={compact ? 6 : 4} hover={false}
      style={(l) => ({ width: size, height: size, marginLeft: -6, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: l.hovered || l.pressed ? step : "transparent" })}>
      <Icon name={shut ? "ChevronRight" : "ChevronDown"} size={14} color={c.foregroundMuted} />
    </Press>
  );

  if (compact) {
    type Row = { key: string; head?: string; entry?: Entry<T>; note?: string; errors?: ReactNode[] };
    const rows: Row[] = [];
    for (const repo of repos) {
      const shut = !single && lanes.isCollapsed(repo);
      rows.push({ key: `h:${repo}`, head: repo });
      if (shut) continue;
      const errs = errorsOf(repo);
      if (errs.length) rows.push({ key: `e:${repo}`, errors: errs });
      if (loading) { rows.push({ key: `s:${repo}`, note: "" }); continue; }
      if (!sel) continue;
      const items = inLane(sel, repo);
      const shownHere = compactCards.shown.filter((e) => e.item.repo === repo);
      if (!has(sel, repo)) rows.push({ key: `n:${repo}`, note: `Not a state in ${repo}` });
      else if (!items.length && !shownHere.length) rows.push({ key: `n:${repo}`, note: `No ${p.noun} in ${sel.title}` });
      else for (const entry of shownHere) rows.push({ key: entry.key, entry });
    }
    const heads = rows.flatMap((r, i) => (r.head ? [i] : []));
    return (
      <View style={{ flex: 1, backgroundColor: canvas }}>
        {top}
        <Pills cols={p.cols} selected={sel?.key} count={count} onPick={p.onPick} />
        <CardScope card={card}>
        <FlatList
          style={{ flex: 1, backgroundColor: canvas }}
          data={rows}
          keyExtractor={(r) => r.key}
          stickyHeaderIndices={heads}
          renderItem={({ item: r, index }) => {
            if (r.head) {
              const repo = r.head;
              const shut = !single && lanes.isCollapsed(repo);
              // The section header keeps the host's colors (the chip is not a card of this column).
              return (
                <UiContext.Provider value={ui}>
                <View accessibilityRole="header" style={{ minHeight: 44, paddingHorizontal: 12, marginTop: index ? 8 : 0, flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: canvas }}>
                  {toggle(repo, shut, 32)}
                  <Text numberOfLines={1} style={{ flex: 1, fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{repo}</Text>
                  {shut && sel && has(sel, repo) && !loading ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: muted, fontVariant: TABULAR }}>{inLane(sel, repo).length}</Text> : null}
                  {chip(repo)}
                </View>
                </UiContext.Provider>
              );
            }
            const body = r.entry ? <MotionCard entry={r.entry} wide={false} gone={compactCards.gone} settled={compactCards.settled} onFly={NOOP} render={p.render} />
              : r.errors ? <View style={{ gap: 8 }}>{r.errors}</View>
              : r.note === "" ? <View style={{ gap: space[2] }}><Skeleton /><Skeleton h={56} /></View>
              : <Text style={{ fontSize: type.body.fontSize, color: muted, paddingVertical: 4 }}>{r.note}</Text>;
            return <View style={{ paddingHorizontal: 12, paddingBottom: 8 }}>{body}</View>;
          }}
          contentContainerStyle={{ paddingBottom: 16 }}
          refreshControl={<RefreshControl refreshing={q.isRefetching && !loading} onRefresh={() => void q.refetch()} tintColor={c.foregroundMuted} />}
        />
        </CardScope>
      </View>
    );
  }

  const gridWidth = p.cols.length * p.width + (p.cols.length - 1) * GAP;
  // The lane header follows the horizontal scroll, so it stays at the left edge (a sticky-left the host lacks).
  const pinned = { transform: [{ translateX: scrollX }] };
  const cell = (col: Col<T>, repo: string) => {
    if (!has(col, repo)) {
      return <Text style={{ width: p.width, fontSize: type.meta.fontSize, color: muted, paddingHorizontal: 4, paddingVertical: 10 }}>Not a state here</Text>;
    }
    const items = inLane(col, repo);
    const target = !!col.target?.(repo);
    const cellId = `${repo}\0${col.key}`;
    const content = (
      <CardScope card={card}>
        <View style={{ gap: space[2] }}>
          {loading ? <><Skeleton /><Skeleton h={56} /></> : null}
          <CardList items={items} loading={loading} wide render={p.render} target={target} accent={c.accent} muted={muted} onFly={(on) => fly(cellId, on)} />
        </View>
      </CardScope>
    );
    // The cell sits on the canvas, with no fill of its own: the highlight is a layer behind the cards that fades in on
    // `snap`. The bleed and the transparent border are always there, so highlighting never shifts the layout.
    const style: ViewStyle = { width: p.width + 8, margin: -4, padding: 3, borderRadius: radius.panel, borderWidth: 1, borderColor: "transparent", zIndex: flying[cellId] ? 20 : 0 };
    return (
      <View key={col.key} style={style}>
        <DropGlow on={target} fill={step} border={c.accent} />
        {col.zone ? col.zone(repo, content) : content}
      </View>
    );
  };
  return (
    <View style={{ flex: 1, backgroundColor: canvas }}>
      {top}
      <Animated.ScrollView ref={wideRef as never} horizontal style={{ flex: 1 }} scrollEventThrottle={16} contentContainerStyle={{ paddingHorizontal: 16, alignItems: "stretch" }}
        onLayout={(e) => { wideView.width = e.nativeEvent.layout.width; }}
        onScroll={onWideScroll}>
        <ScrollView style={{ width: gridWidth }} stickyHeaderIndices={[0]} contentContainerStyle={{ paddingBottom: 24 }}>
          <View style={{ flexDirection: "row", gap: GAP, paddingTop: 12, paddingBottom: 8, backgroundColor: canvas, borderBottomWidth: 1, borderColor: c.border }}>
            {p.cols.map((col) => (
              // The state label is the tooltip when the title is its plain name; the title is the header either way.
              <Press key={col.key} disabled dim={false} hover={false} title={col.name && col.name !== col.title ? col.name : undefined} accessible={false} style={{ width: p.width }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], paddingHorizontal: 4 }}>
                  <StateMark shape={col.shape ?? "ring"} family={col.family} />
                  <Text accessibilityRole="header" accessibilityLabel={col.name} numberOfLines={1} style={{ flexShrink: 1, fontSize: type.section.fontSize, lineHeight: type.section.lineHeight, fontWeight: type.section.fontWeight, color: c.foreground }}>{col.title}</Text>
                  <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: muted, fontVariant: TABULAR }}>{count(col)}</Text>
                </View>
              </Press>
            ))}
          </View>
          {repos.map((repo, i) => {
            const shut = !single && lanes.isCollapsed(repo);
            const errs = errorsOf(repo);
            return (
              <View key={repo} style={{ paddingTop: 16, marginTop: i ? 8 : 0, borderTopWidth: i ? 1 : 0, borderColor: c.border, gap: 8 }}>
                <Animated.View style={[{ height: 40, flexDirection: "row", alignItems: "center", gap: 12, alignSelf: "flex-start" }, pinned]}>
                  {toggle(repo, shut, 28)}
                  <Press accessibilityRole="link" accessibilityLabel={`Open ${repo} on GitHub`} onPress={() => open(`https://github.com/${repo}`)} hover={false}
                    style={(l) => ({ flexDirection: "row", alignItems: "center", gap: 4, borderRadius: 6, backgroundColor: l.hovered || l.pressed ? step : "transparent" })}>
                    <Text accessibilityRole="header" numberOfLines={1} style={{ fontSize: 14, fontWeight: "600", color: c.foreground }}>{repo}</Text>
                    <Icon name="ExternalLink" size={12} color={c.foregroundMuted} />
                  </Press>
                  <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: muted, fontVariant: TABULAR }}>
                    {loading ? "–" : laneTotal(repo)} {p.noun === "issues" ? (laneTotal(repo) === 1 ? "issue" : "issues") : laneTotal(repo) === 1 ? "PR" : "PRs"}
                  </Text>
                  {chip(repo)}
                </Animated.View>
                {errs.length ? <Animated.View style={[{ gap: 8, maxWidth: 720 }, pinned]}>{errs}</Animated.View> : null}
                {shut ? (
                  <View style={{ flexDirection: "row", gap: GAP }}>
                    {p.cols.map((col) => (
                      <Text key={col.key} accessibilityLabel={has(col, repo) ? `${col.title}: ${inLane(col, repo).length}` : `${col.title}: not a state here`}
                        style={{ width: p.width, paddingHorizontal: 4, fontSize: type.meta.fontSize, fontWeight: "500", color: muted, fontVariant: TABULAR }}>
                        {loading ? "–" : has(col, repo) ? inLane(col, repo).length : "–"}
                      </Text>
                    ))}
                  </View>
                ) : (
                  <View style={{ flexDirection: "row", gap: GAP, alignItems: "flex-start", paddingHorizontal: 4 }}>
                    {p.cols.map((col) => <View key={col.key} style={{ width: p.width, zIndex: flying[`${repo}\0${col.key}`] ? 20 : 0 }}>{cell(col, repo)}</View>)}
                  </View>
                )}
              </View>
            );
          })}
        </ScrollView>
      </Animated.ScrollView>
    </View>
  );
}

function Pills<T>({ cols, selected, count, onPick }: { cols: Col<T>[]; selected?: string; count(c: Col<T>): string; onPick(k: string): void }) {
  const { c, base, reduceMotion } = useUi();
  const { card } = boardSurfaces(base); // an unselected pill is a card on the canvas, so it keeps a shape in a light theme
  const ref = useRef<NativeScrollView>(null);
  const xs = useRef<Record<string, number>>({});
  const at = useRef(0); // the row's scroll offset now
  const { scrollTo: flowScroll, notify: flowNotify } = useFlowScroll(reduceMotion);
  // The selected pill is brought into view on `flow`; the first layout and a layout shift place it at once.
  const reveal = (animated: boolean) => {
    const x = selected ? xs.current[selected] : undefined;
    if (x === undefined) return;
    if (animated) flowScroll(ref.current, Math.max(0, x - 12), at.current);
    else ref.current?.scrollTo({ x: Math.max(0, x - 12), animated: false });
  };
  useEffect(() => reveal(true), [selected]); // eslint-disable-line react-hooks/exhaustive-deps -- reveal only when the selection changes
  return (
    <View style={{ borderBottomWidth: 1, borderColor: c.border }}>
      <ScrollView ref={ref} horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ padding: 12, gap: 8 }}
        scrollEventThrottle={16} onScroll={(e) => { at.current = e.nativeEvent.contentOffset.x; flowNotify(at.current); }}>
        {cols.map((col) => {
          const on = col.key === selected;
          // The selected pill is inverted (neutral); every pill carries its state icon, the selected one in the inverted text color.
          const fg = on ? c.surface0 : c.foreground;
          return (
            <Press key={col.key} accessibilityRole="tab" aria-selected={on} onPress={() => onPick(col.key)} hitSlop={6}
              onLayout={(e) => { xs.current[col.key] = e.nativeEvent.layout.x; if (on) reveal(false); }}
              style={{
                height: 32, paddingHorizontal: space[3], borderRadius: radius.pill, flexDirection: "row", alignItems: "center", gap: 6,
                backgroundColor: on ? c.foreground : card, borderWidth: 1, borderColor: on ? c.foreground : c.border,
              }}>
              <StateMark shape={col.shape ?? "ring"} family={col.family} size={14} color={on ? c.surface0 : undefined} />
              <Text style={{ fontSize: type.body.fontSize, fontWeight: on ? "600" : "500", color: fg }}>{col.title}</Text>
              <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: on ? c.surface0 : c.foregroundMuted, opacity: on ? 0.7 : 1, fontVariant: TABULAR }}>{count(col)}</Text>
            </Press>
          );
        })}
      </ScrollView>
    </View>
  );
}

/* ---------- State tones (client/tint.ts) ---------- */

// The tone of a family on the host theme; the same object per theme and family, so ToneScope's context stays stable.
function useTone(): (f: Family | null) => Tone | null {
  const { base } = useUi();
  return (f) => cachedTone(base, f);
}

// Draws its children in a column's tone: cards, pills, hovers and muted text inside take the state's colors.
function ToneScope({ t, children }: { t: Tone | null; children: ReactNode }) {
  const ui = useUi();
  const value = useMemo(
    () => (t ? { ...ui, c: {
        ...ui.base, surface1: t.card, surface2: t.chip, border: t.border, foregroundMuted: t.muted,
        statusSuccess: t.success, statusWarning: t.warning, statusDanger: t.danger,
      } } : ui),
    [ui, t],
  );
  return <UiContext.Provider value={value}>{children}</UiContext.Provider>;
}

// The cards of a board sit one step above its canvas (client/tokens.ts boardSurfaces): a light theme draws them on surface0.
function CardScope({ card, children }: { card: string; children: ReactNode }) {
  const ui = useUi();
  const value = useMemo(() => (ui.base.surface1 === card ? ui : { ...ui, c: { ...ui.base, surface1: card } }), [ui, card]);
  return <UiContext.Provider value={value}>{children}</UiContext.Provider>;
}

/* ---------- Small components ---------- */

function TitleLink({ title, url, label }: { title: string; url: string; label: string }) {
  const { c } = useUi();
  return (
    <Press accessibilityRole="link" accessibilityLabel={label} onPress={() => open(url)} hover={false}>
      <Text numberOfLines={3} style={{ fontSize: type.title.fontSize, fontWeight: type.title.fontWeight, lineHeight: type.title.lineHeight, color: c.foreground }}>{title}</Text>
    </Press>
  );
}

// What a card's work is at: the kit chip, so it reads before the muted text beside it.
function StageChip({ label }: { label: string }) {
  return <Chip label={label} />;
}

// The state icon (client/state-icon.ts): its shape tells the state, the family's hue adds to it. `label` names the state for
// screen readers; without one the mark is decorative (a pill whose text already names it). `color` overrides the hue, for a
// mark on an inverted fill. A host theme whose surface cannot be read gets a neutral gray.
function StateMark({ shape, family, label, size = 16, color }: { shape: StateShape; family: Family | null; label?: string; size?: number; color?: string }) {
  const { base } = useUi();
  const known = !!parse(base.surface0);
  return (
    <View accessible={!!label} accessibilityRole={label ? "image" : undefined} accessibilityLabel={label} style={{ width: size, height: size }}>
      <Icon icon={stateIcon(shape, family, isDarkSurface(base.surface0), color ?? (known ? undefined : "#8a8a8a"))} size={size} />
    </View>
  );
}

function ManualBadge() {
  const { c } = useUi();
  const tone = useTone()(MANUAL_FAMILY);
  return (
    <View accessible accessibilityLabel="Manual mode: maintainer-managed"
      style={{ height: 20, flexDirection: "row", alignItems: "center", gap: 4, borderWidth: 1, borderColor: tone?.border ?? c.border, backgroundColor: tone?.chip ?? c.surface2, borderRadius: radius.pill, paddingHorizontal: space[2] }}>
      <Icon name="Hand" size={11} color={tone?.dot ?? c.foreground} />
      <Text style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: tone?.muted ?? c.foreground }}>Manual</Text>
    </View>
  );
}

// shrink: one line that gives way before the controls beside it (a long owner/name tag next to agent avatars).
function Meta({ children, label, shrink }: { children: ReactNode; label?: string; shrink?: boolean }) {
  const { c } = useUi();
  return (
    <Text accessibilityLabel={label} numberOfLines={shrink ? 1 : undefined}
      style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR, flexShrink: shrink ? 1 : undefined }}>
      {children}
    </Text>
  );
}

// A card's lane names its repository; with several, screen readers still hear owner/name with the number.
const refOf = (x: { repo: string; number: number }, multi: boolean) => (multi ? `${x.repo}#${x.number}` : `#${x.number}`);

function LoadError({ what, error, onRetry }: { what: string; error: unknown; onRetry(): void }) {
  const toast = useToast();
  return signedOut(error) ? <GhBanner toast={toast} onRetry={onRetry} /> : <Banner text={`Couldn't load ${what}`} detail={msg(error)} onRetry={onRetry} />;
}

// The cards of one wide cell, with presence (a card a refresh removes stays until its exit ends), and the drop slot above
// them. The slot's own mount state lives here, so the cards render again, and measure their new place, when it opens or closes.
function CardList<T extends { repo: string; number: number }>(p: {
  items: T[]; loading: boolean; wide: boolean; render(t: T): ReactNode; target: boolean; accent: string; muted: string; onFly(on: boolean): void;
}) {
  const { reduceMotion } = useUi();
  const { shown, gone, settled } = usePresence(p.loading ? NO_CARDS as T[] : p.items, keyOf, p.loading);
  // The drop slot opens on `glide`; the empty column's own slot shows when no drop is offered.
  const slot = useEnter(p.target, { feel: "glide", reduceMotion });
  const empty = !p.loading && !p.items.length;
  return (
    <>
      {slot.mounted ? <Animated.View style={slot.style}><Slot color={p.accent} height={40} /></Animated.View> : empty ? <Slot color={p.muted} height={40} /> : null}
      {shown.map((e) => <MotionCard key={e.key} entry={e} wide={p.wide} gone={gone} settled={settled} onFly={p.onFly} render={p.render} />)}
    </>
  );
}
const NOOP = () => {};
const NO_CARDS: { repo: string; number: number }[] = [];

// One card of a board, with its enter, exit and slide (useCardMotion). A leaving card takes no input.
function MotionCard<T extends { repo: string; number: number }>(p: { entry: Entry<T>; wide: boolean; gone(key: string): void; settled(key: string): void; onFly(on: boolean): void; render(t: T): ReactNode }) {
  const { reduceMotion } = useUi();
  const { entry: e } = p;
  const { bind, onLayout, style } = useCardMotion({ id: e.key, leaving: e.leaving, fresh: e.fresh, order: e.order, wide: p.wide, reduceMotion, onGone: () => p.gone(e.key), onSettled: () => p.settled(e.key), onFly: p.onFly });
  return (
    <Animated.View ref={bind as never} onLayout={onLayout} style={style} pointerEvents={e.leaving ? "none" : "auto"}>
      {p.render(e.item)}
    </Animated.View>
  );
}

// The drop highlight of a cell: a layer behind the cards (fill and outline) whose opacity springs on `snap`.
function DropGlow({ on, fill, border }: { on: boolean; fill: string; border: string }) {
  const o = useAnimatedValue(0);
  useEffect(() => { springTo(o, on ? 1 : 0, "snap"); }, [on, o]);
  return (
    <Animated.View pointerEvents="none"
      style={{ position: "absolute", top: -1, left: -1, right: -1, bottom: -1, borderRadius: radius.panel, borderWidth: 1, borderColor: border, backgroundColor: fill, opacity: o }} />
  );
}

