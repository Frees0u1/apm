import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { Loading } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { Animated, View } from "react-native";
import { apmSettings, boardChanges, isRepoSwitch, DEFAULT_WINDOW, createScopeMerger, keyOf, webhookScopes, whoami, type Pr, type RunFilter, type StatsWindow } from "../shared/contracts";
import { sameName } from "../shared/helpers.mjs";
import { useFocusReturn } from "./useFocusReturn";
import { useReduceMotion, useViewEnter } from "./motion";
import { Banner, Btn, IconButton, LoadError, msg, Tabs, UiContext, useUi, type Ui } from "./kit";
import { DiscardEditsDialog } from "./ApmSettings";
import { AGENTS_MODE_KEY, agentsFullOn, agentsFullPlace, DEFAULT_AGENTS_MODE, retryLite } from "./agents-line";
import { keptRead } from "./kept";
import { keptLogin } from "./kept-data";
import { useLegacyImport } from "./useLegacyImport";
import { ApmView } from "./Apm";
import { RepoTitle } from "./RepoTitle";
import { scopePrs } from "./repo-scope";
import { useRepoChoice } from "./useRepoChoice";
import { SupervisorOutbox } from "./SupervisorOutbox";
import { ForYouContext, OpenApmContext, OpenRunsContext, RepoEnginesProvider, TabEnginesProvider } from "./RepoEngines";
import { boardGate, loginHeld, loginState, type ConfigData } from "./login";
import { LIST_GC_MS, LIVE_REFRESH_MS, REFRESH_MS, refreshAbout, useUserRefresh } from "./refresh";
import { AgentsTab } from "./AgentsTab";
import { DocsView } from "./Docs";
import { NotificationsView } from "./NotificationsView";
import { refreshStats, StatsView } from "./Stats";
import { OpenRequests, RequestsIndicator, RequestsProvider } from "./Requests";
import { space } from "./tokens";
import { useBoardSubscription } from "./board-subscription";
import { usePrs, usePrPreview, HighlightContext, LiveContext, ReposContext, FocusPrContext, OpenNeedsContext } from "./board-context";
import { Onboarding, SettingsView } from "./SettingsView";
import type { SettingsDirty } from "./settings-draft";
import { TaskBoard, NO_PRS } from "./TaskBoard";
import { ReviewBoard } from "./ReviewBoard";
import { refreshSupervisorDay, SUPERVISOR_DAY_KEY } from "./SupervisorDay";
import { discardCountsAfter, findConfiguredRepo, initialNav, machineLink, machineLinkStep, navReducer, paramNavAction, type BoardView, type ParamView, type SettingsFrom, type SettingsTarget } from "./screen-nav";
import { MachineProvider } from "./MachineContext";
import { MachineButton, MachinePage } from "./MachinePage";
import { ApmBrandMark } from "./brand";
import { TAB, tabTimings } from "./tab-timings.ts";
import { logTabOpens } from "./tab-open-log.ts";
import { tabOpenRecord } from "../shared/tab-open-contract";
import { useBoardLanguage } from "./language";
import { useT } from "./i18n";

// The tab order: a view enters from the side of the tab that was chosen (the settings page is not a tab, so it fades in).
const VIEW_ORDER: readonly string[] = ["reviews", "agents", "tasks", "stats", "docs", "apm"];

export function ApmScreen({ theme, layout, params, navigation }: PluginScreenProps) {
  const reduceMotion = useReduceMotion();
  const t = useT();
  const qc = useQueryClient();
  const [compose, setCompose] = useState<{ open: number; list: number; preview: { id: string; nonce: number } | null }>({ open: 0, list: 0, preview: null });
  const store = useSettings(apmSettings);
  useLegacyImport(store);
  useBoardLanguage();
  const fetchUser = useRpc(whoami);
  const who = useQuery({ queryKey: ["apm", "whoami"], queryFn: () => fetchUser({}), gcTime: LIST_GC_MS });
  const settings = store.status === "ready" ? store.values : null;
  const repos = settings?.repos ?? [];
  const configured = repos.length > 0;
  const ready = store.status === "ready";
  const login = loginState(who), gate = boardGate(store.status, login, configured);
  const multi = repos.length > 1;
  // The repository the title selects; every view under it shows and changes this one only (docs/design.md 7).
  const { repo, choose } = useRepoChoice(repos);
  // Kept data of a repository belongs to the gh login that read it: a live login that differs clears it (client/kept-data.ts).
  // The shell reads whoami for every view, so the check runs wherever the user is.
  const liveUser = who.data?.user ?? null;
  useEffect(() => { if (repo && liveUser) keptLogin(repo, liveUser); }, [repo, liveUser]);
  const scope = useMemo(() => (repo ? [repo] : []), [repo]);
  const ui = useMemo<Ui>(
    () => ({ c: theme.colors, base: theme.colors, compact: layout.compact, touch: layout.compact || layout.platform !== "web", reduceMotion, multi }),
    [theme.colors, layout.compact, layout.platform, reduceMotion, multi],
  );
  const c = ui.c;
  // The view, the page that replaces it (Settings, notifications, the APM configuration page; docs/design.md 9.1) and the
  // one-shot requests the views consume (client/screen-nav.ts).
  const [nav, dispatch] = useReducer(navReducer, initialNav);
  const { view, panel, settingsTarget, settingsFrom, apmRun, runsFilter, liteRequest, focusPr, needsNonce, highlight } = nav;
  // A shortcut into Settings notes its opener; Back puts focus there again.
  const rememberOpener = useFocusReturn(panel === "settings" && settingsFrom !== null);
  // Full screen of the Agents tab (docs/design.md 10.2): the Toolbar is not drawn. Any move to another view or page ends it.
  const [agentsFull, setAgentsFull] = useState(false);
  const place = agentsFullPlace(view, panel, repo);
  const [lastPlace, setLastPlace] = useState(place);
  if (place !== lastPlace) { setLastPlace(place); setAgentsFull(false); }
  const full = agentsFullOn(agentsFull, view, panel !== null);
  const settingsOpen = panel === "settings";
  // Unsaved edits in Settings: leaving Settings asks about Board preferences, Time zone and Run settings; a repository switch asks only about Run settings.
  const dirtyRef = useRef<SettingsDirty>({ leave: 0, repoSwitch: 0 });
  const reportDirty = useCallback((d: SettingsDirty) => { dirtyRef.current = d; }, []);
  const [leaving, setLeaving] = useState<{ n: number; scope: "leave" | "repoSwitch"; go(): void } | null>(null);
  const guard = (go: () => void, scope: "leave" | "repoSwitch" = "leave") => {
    const n = dirtyRef.current[scope];
    if (n > 0) setLeaving({ n, scope, go });
    else go();
  };
  // The toolbar's Machine button opens the page, or closes it when it is open.
  const machineOpen = panel === "machine";
  const toggleMachine = () => guard(() => dispatch(machineOpen ? { type: "closePanel" } : { type: "openMachine" }));
  const discardAndGo = () => {
    const go = leaving?.go;
    dirtyRef.current = discardCountsAfter(dirtyRef.current, leaving?.scope ?? "leave");
    setLeaving(null);
    go?.();
  };
  // The compact column picked per board, kept across board switches.
  const [picked, setPicked] = useState<Record<BoardView, string | undefined>>({ tasks: undefined, reviews: undefined, stats: undefined, apm: undefined, agents: undefined, docs: undefined });
  // The Stats view's window, kept across view switches (docs/design.md 8.2).
  const [statsWindow, setStatsWindow] = useState<StatsWindow>(DEFAULT_WINDOW);
  // The Docs view's open file, kept across view switches and tied to its repository (docs/design.md 11.2).
  const [docsOpen, setDocsOpen] = useState<{ repo: string; path: string } | null>(null);
  // A repository switch clears it: the slot of another repository is dropped in the same render.
  if (docsOpen && docsOpen.repo !== repo) setDocsOpen(null);
  // The optional run the Runs panel opens, and the request to show Agents in Lite (nonces; docs/design.md 9.1, 10.1), are in `nav`.
  const focusValue = useMemo(() => ({ focus: focusPr, consume: () => dispatch({ type: "consumeFocus" }) }), [focusPr]);
  const needsValue = useMemo(() => ({ nonce: needsNonce, open: () => guard(() => dispatch({ type: "openNeeds" })) }), [needsNonce]);
  // A configured repository named by a link, a notification or a chip is selected first; its name is the one in the list.
  // A switch drops the requests aimed at the old repository (a Review focus, a run to open), so they cannot fire when it is chosen again.
  // Choosing the repository already selected moves nothing, so it asks about no edits (the page would stay mounted with them).
  const switchRepo = (name: string) => (isRepoSwitch(name, repo) ? guard(() => { dispatch({ type: "switchRepo" }); choose(name); }, "repoSwitch") : choose(name));
  const select = (name: string | undefined) => {
    const own = findConfiguredRepo(repos, name);
    if (own) switchRepo(own);
    return own;
  };
  // The notifications page of the selected repository (a board notice names it with `notifications` and `repo`; Settings links to it).
  // Check the repository before guarding so an unknown repository link never prompts to discard or zeroes dirty counts.
  const openNotifications = (name?: string) => {
    const own = findConfiguredRepo(repos, name);
    if (name && !own) return;
    guard(() => {
      if (own) switchRepo(own);
      dispatch({ type: "openPanel", panel: "notifications" });
    });
  };
  const openApm = (name?: string) => guard(() => {
    select(name);
    dispatch({ type: "openApm" });
  });
  // The Runs panel is in Agents › Lite: with a run its task brief opens, without one the list (optionally on a filter).
  const openRuns = (name?: string, runId?: string, filter?: RunFilter) => guard(() => {
    select(name);
    dispatch({ type: "openRuns", run: runId, filter });
  });
  const enter = useViewEnter(panel ? "settings" : view, VIEW_ORDER, reduceMotion);
  const openReview = (pr: Pr | null) => guard(() => dispatch({ type: "openReview", key: pr ? keyOf(pr) : undefined }));
  // GitHub webhook deliveries (Settings › Live updates): refetch only when the delivery version advances, and only the
  // lists the burst's events can change (an issue-only burst skips the PR lists, a check-only burst the issue list).
  const [live, setLive] = useState(false);
  const lastChangeVersion = useRef<number | null>(null);
  // Bursts more than the server's coalescing window apart are merged again here into one refetch per list. A fetch
  // already running (a poll, say) is restarted, never reused: it may have read GitHub before the delivery.
  const merger = useMemo(() => createScopeMerger((scopes) => {
    if (scopes.issues) {
      void qc.invalidateQueries({ queryKey: ["apm", "issues"] });
      void qc.invalidateQueries({ queryKey: ["apm", "issues-preview"] });
    }
    if (scopes.prs) {
      void qc.invalidateQueries({ queryKey: ["apm", "prs"] });
      void qc.invalidateQueries({ queryKey: ["apm", "summary"] });
    }
  }), [qc]);
  useEffect(() => () => merger.cancel(), [merger]);
  // Leaving the board screen ends the recording, so the next entry to the same tab is a new open.
  useEffect(() => () => tabTimings.reset(), []);
  // Each tab open that draws goes to the server's log (client/tab-open-log.ts); the send is not timed and changes no state.
  const sendTabOpen = useRpc(tabOpenRecord);
  useEffect(() => logTabOpens(tabTimings, sendTabOpen), [sendTabOpen]);
  useBoardSubscription(boardChanges, {}, (event) => {
    setLive(event.live);
    if (lastChangeVersion.current !== null && event.version > lastChangeVersion.current) merger.push(webhookScopes(event.events));
    lastChangeVersion.current = event.version;
  });
  const allPrs = usePrs(configured, live ? LIVE_REFRESH_MS : REFRESH_MS, repo);
  // The selected repository's pull requests (client/repo-scope.ts); the cache keeps one entry per repository, and the
  // scope stays as a guard for an answer that arrives late for another repository.
  const scoped = useMemo(() => (allPrs.data ? scopePrs(allPrs.data, repo) : undefined), [allPrs.data, repo]);
  const preview = usePrPreview(repo);
  // Retry on For you runs the failed reads again: the login, the full list (with a fresh config read) and the preview.
  // `retrying` holds the review actions back until the retried list has answered, so a login that recovers first does
  // not bring back the rows of an older read.
  const [retrying, setRetrying] = useState(false);
  const retryPrs = () => {
    setRetrying(true);
    void who.refetch();
    void preview.refetch();
    void allPrs.retry().finally(() => setRetrying(false));
  };
  const prs = { ...allPrs, data: scoped, retry: retryPrs } as typeof allPrs;
  // A failed login read counts as a failed list: the rows of an older read do not stand in for it.
  // The login read's error (also a failed refetch that kept the earlier user) and a confirmed signed-out answer take precedence.
  const loginFailed = loginHeld(who);
  // A configured board draws when the login read failed too (it shows the error and a Retry where the login is needed).
  const data: ConfigData | null = settings && (who.data || login === "pending" || (login === "failed" && configured)) ? {
    settings, login, user: who.data?.user ?? null, error: who.data?.error ?? (login === "failed" ? msg(who.error) : null),
    save: async (next) => {
      if (store.status !== "ready" || !(await store.save(next, store.revision))) throw new Error(t("shell.settingsSaveFailed"));
    },
  } : null;
  const retry = () => { void store.reload(); void who.refetch(); };
  const openAgent = useMemo(() => (navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined), [navigation]);
  // Show a filed issue: the Tasks board, the card outlined, the list fetched again so the card is there.
  // Check the repository before guarding so an unknown repository link never prompts to discard or zeroes dirty counts.
  const showIssue = (name: string, number: number) => {
    const own = findConfiguredRepo(repos, name);
    if (!own) return;
    guard(() => {
      switchRepo(own);
      dispatch({ type: "showIssue", key: `${own}#${number}` });
      void qc.invalidateQueries({ queryKey: ["apm", "issues"] });
    });
  };
  useEffect(() => {
    if (!highlight) return;
    const timer = setTimeout(() => dispatch({ type: "clearHighlight" }), 2000);
    return () => clearTimeout(timer);
  }, [highlight]);
  // Screen params from a notification, the command center or the sidebar: issue (+repo), preview, requests, compose, view. An effect: showIssue also invalidates a query.
  const paramKey = JSON.stringify(params ?? {});
  const machineHandled = useRef<string | null>(null);
  useEffect(() => {
    // A machine link belongs to no repository: it needs the settings read, not a configured repository.
    // Each link opens the page once: a later change of `configured` or `ready` (a first repository, a settings reload) runs this effect again.
    const isMachine = machineLink(params);
    const step = machineLinkStep(machineHandled.current, paramKey, isMachine, ready);
    machineHandled.current = step.handled;
    if (step.open) guard(() => dispatch({ type: "openMachine" }));
    if (isMachine) return;
    // The repositories come with the settings: until they are read, a repository named by the params cannot be matched, so the command waits.
    if (!configured) return;
    // A board notice carries `notifications` (a nonce) and `repo`, no `issue`: it opens the notifications page of that repository.
    const action = paramNavAction(params, repos, repo);
    if (action.kind === "issue") showIssue(action.repo, action.issue);
    else if (action.kind === "notifications") openNotifications(action.repo);
    else if (action.kind === "view") {
      const handlers: Record<ParamView, () => void> = {
        needs: needsValue.open, reviews: () => openReview(null), apm: () => openApm(params?.repo), running: () => openRuns(params?.repo), stats: () => dispatch({ type: "showView", view: "stats" }),
      };
      guard(() => { if (action.repo) switchRepo(action.repo); handlers[action.view](); });
    } else if (action.kind === "repo") switchRepo(action.repo);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- applies a one-shot navigation command (params) that arrives from outside; it cannot be derived from state
    if (params?.preview) setCompose((x) => ({ ...x, preview: { id: params.preview!, nonce: (x.preview?.nonce ?? 0) + 1 } }));
    else if (params?.requests) setCompose((x) => ({ ...x, list: x.list + 1 }));
    if (params?.compose) setCompose((x) => ({ ...x, open: x.open + 1 }));
  }, [paramKey, configured, ready]); // eslint-disable-line react-hooks/exhaustive-deps -- paramKey stands for params

  // A reduced toolbar row (the mark and the Machine button) stays above `content`, which the Machine page replaces while open.
  // It serves the screens that have no board toolbar: Onboarding (no repository) and the GitHub login error.
  const noRepoShell = (content: ReactNode) => (
    <>
      <View style={{ paddingHorizontal: ui.compact ? space[3] : space[4], minHeight: ui.compact ? 52 : 56, flexDirection: "row", alignItems: "center", gap: space[2], borderBottomWidth: 1, borderColor: c.border }}>
        <ApmBrandMark size={ui.compact ? 26 : 28} />
        <View style={{ flex: 1 }} />
        <MachineButton open={machineOpen} onPress={toggleMachine} />
      </View>
      {machineOpen ? <MachinePage openAgent={openAgent} /> : content}
    </>
  );
  let body: ReactNode;
  let boardShown = false;
  if (gate === "loading") body = <Loading />;
  else if (store.status === "error" || store.status === "invalid") {
    body = (
      <View style={{ padding: space[4] }}>
        <Banner text={t("shell.settingsLoadFailed", { error: store.error })} onRetry={retry}>
          {store.status === "invalid" ? <Btn kind="secondary" label={t("shell.resetSettings")} a11y={t("shell.resetSettingsA11y")} onPress={() => void store.reset()} /> : null}
        </Banner>
      </View>
    );
  } else if (gate === "login-failed" || !data) {
    const loginError = <View style={{ padding: space[4] }}><LoadError what={t("shell.githubLogin")} error={who.error} onRetry={retry} /></View>;
    // The Machine page needs no GitHub login: once the settings are read, the reduced toolbar row and the page stay reachable.
    body = ready ? noRepoShell(loginError) : loginError;
  } else if (gate === "onboarding") body = noRepoShell(<Onboarding data={data} onRetry={retry} />);
  else {
    const pick = (k: string) => setPicked((p) => ({ ...p, [view]: k }));
    // Runs › Change and the APM view open Run settings; the Machine page's profile link opens the selected profile.
    const openSettings = (target: SettingsTarget, from: SettingsFrom) => guard(() => { rememberOpener(); dispatch({ type: "openSettings", target, from }); });
    const openApmConfig = () => openSettings("runs", "view");
    const showView = (v: BoardView) => guard(() => dispatch({ type: "showView", view: v }));
    // The page of one repository: a switch remounts it, and the guard has asked about its edits before that.
    const panelPages: Record<NonNullable<typeof panel>, () => ReactNode> = {
      // Each shortcut mounts Settings again on its group; the toolbar button (no target) keeps key 0.
      settings: () => <SettingsView key={settingsTarget?.nonce ?? 0} data={data} onRetry={retry} repo={repo} repos={repos} onRepo={switchRepo} target={settingsTarget} onDirty={reportDirty}
        onBack={settingsFrom ? () => guard(() => dispatch({ type: "closeSettings" })) : null} onStats={() => showView("stats")} onNotifications={() => openNotifications()} />,
      notifications: () => <NotificationsView key={repo} repo={repo} onBack={() => dispatch({ type: "openPanel", panel: "settings" })} onShowIssue={showIssue} onShowMachine={() => guard(() => dispatch({ type: "openMachine" }))} />,
      machine: () => <MachinePage openAgent={openAgent} repo={repo} onRunSettings={() => openSettings("profile", "machine")} />,
    };
    // A switch remounts the repository views, so no sheet, draft or focus request of the old repository survives it.
    const viewPages: Record<BoardView, () => ReactNode> = {
      tasks: () => <TabEnginesProvider repo={repo}><TaskBoard key={repo} picked={picked.tasks} onPick={pick} openAgent={openAgent} prs={prs.data?.prs ?? NO_PRS} onOpenReview={openReview} /></TabEnginesProvider>,
      stats: () => <StatsView key={repo} repo={repo} window={statsWindow} onWindow={setStatsWindow} />,
      docs: () => <DocsView key={repo} repo={repo} open={docsOpen?.repo === repo ? docsOpen.path : null} onOpen={(path) => setDocsOpen(path ? { repo, path } : null)} />,
      agents: () => <AgentsTab key={repo} repo={repo} openAgent={openAgent} full={full} onFull={setAgentsFull} openRun={apmRun} liteRequest={liteRequest} runsFilter={runsFilter} onConsumeOpenRun={() => dispatch({ type: "consumeRun" })} onConsumeRunsFilter={() => dispatch({ type: "consumeRunsFilter" })} onSettings={openApmConfig} />,
      apm: () => <ApmView repo={repo} onSettings={openApmConfig} openAgent={openAgent} />,
      reviews: () => <TabEnginesProvider repo={repo}><ReviewBoard key={repo} q={prs} repo={repo} preview={preview.data} loginFailed={loginFailed} retrying={retrying} openAgent={openAgent} /></TabEnginesProvider>,
    };
    // A tab open starts when the view or the repository changes (a page that is not a tab ends the recording). It is a plain call
    // that changes no state, so the same render twice starts one open (client/tab-timings.ts).
    boardShown = true;
    tabTimings.ensure(panel ? null : `${view}|${repo}`, TAB[view], repo, view);
    body = (
      <RequestsProvider repos={repos} repo={repo} login={data.login}
        openAgent={openAgent}
        // A request filed for another repository keeps its toast but does not move the Board.
        onFiled={(row) => { if (row.number && sameName(row.repo, repo)) showIssue(row.repo, row.number); }}>
        <RepoEnginesProvider repo={repo}>
        <OpenRequests signal={compose} />
        {full ? null : <Toolbar view={panel === "settings" || panel === "notifications" || panel === "machine" ? null : view} repos={repos} repo={repo} onRepo={switchRepo} settings={settingsOpen}
          machine={machineOpen} onMachine={toggleMachine}
          onView={showView} onSettings={() => guard(() => dispatch(settingsOpen ? { type: "closePanel" } : { type: "openPanel", panel: "settings" }))} />}
        <DiscardEditsDialog leaving={leaving} onKeep={() => setLeaving(null)} onDiscard={discardAndGo} />
        <HighlightContext.Provider value={highlight}>
          <LiveContext.Provider value={live}>
          <ReposContext.Provider value={scope}>
          <OpenApmContext.Provider value={openApm}>
          <OpenRunsContext.Provider value={openRuns}>
          <FocusPrContext.Provider value={focusValue}>
          <OpenNeedsContext.Provider value={needsValue}>
          <Animated.View style={[{ flex: 1 }, enter]}>
          {panel ? panelPages[panel]() : null}
          {!panel ? viewPages[view]() : null}
          </Animated.View>
          </OpenNeedsContext.Provider>
          </FocusPrContext.Provider>
          </OpenRunsContext.Provider>
          </OpenApmContext.Provider>
          </ReposContext.Provider>
          </LiveContext.Provider>
        </HighlightContext.Provider>
        </RepoEnginesProvider>
      </RequestsProvider>
    );
  }
  // The loading, error, login and onboarding pages are no tab: coming back to the same tab is a new open.
  if (!boardShown) tabTimings.ensure(null);
  return (
    <UiContext.Provider value={ui}>
      <MachineProvider>
        <View style={{ flex: 1, backgroundColor: c.surface0 }}>{body}</View>
      </MachineProvider>
    </UiContext.Provider>
  );
}

/* ---------- Toolbar: brand and repository, then the engine, requests and settings; the view tabs on a row under it ---------- */

// The list each view's Refresh button reads again; For you (and no view) reads the pull requests.
const REFRESH_KEY: Record<BoardView, string> = { tasks: "issues", stats: "stats", apm: "config", agents: "line", docs: "docs", reviews: "prs" };

function Toolbar(p: { view: BoardView | null; repos: string[]; repo: string; onRepo(repo: string): void; settings: boolean; machine: boolean; onMachine(): void; onView(v: BoardView): void; onSettings(): void }) {
  const { c, compact } = useUi();
  const t = useT();
  const forYou = useContext(ForYouContext);
  // The For you count is the Needs you total of the selected repository's model, less the answered cards; the shell
  // reads no other repository.
  const badge = forYou.get(p.repo.toLowerCase())?.needsYou?.total ?? 0;
  const qc = useQueryClient();
  const key = ["apm", p.settings ? "workflows" : p.view ? REFRESH_KEY[p.view] : "prs"];
  // The button spins for its own press only, not for background refetches of the same lists.
  const press = useUserRefresh(() => {
    // Settings and About: the workflow files and issue forms are read from GitHub again, like About › Refresh.
    if (p.settings) return refreshAbout(qc);
    // Tasks also reads its local preview again.
    if (p.view === "tasks") return Promise.all([qc.invalidateQueries({ queryKey: key }), qc.invalidateQueries({ queryKey: ["apm", "issues-preview"] })]);
    // Stats asks the server for a fresh read too, past its 2-minute cache.
    if (p.view === "stats" && !p.settings) return refreshStats(qc);
    // Agents › Lite mounts no line query: Refresh reads its Runs sections again instead.
    if (p.view === "agents" && !p.settings && keptRead(AGENTS_MODE_KEY, DEFAULT_AGENTS_MODE) === "lite") return retryLite();
    // For you also shows Supervisor today, read on its own (client/SupervisorDay.tsx).
    if (!p.settings && p.view === "reviews") return Promise.all([qc.invalidateQueries({ queryKey: key }), refreshSupervisorDay(() => qc.invalidateQueries({ queryKey: SUPERVISOR_DAY_KEY }))]);
    return qc.invalidateQueries({ queryKey: key });
  });
  const one = p.repo || null;
  return (
    <View style={{ paddingHorizontal: compact ? space[3] : space[4], borderBottomWidth: 1, borderColor: c.border }}>
      <View style={{ minHeight: compact ? 52 : 56, flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <RepoTitle key={JSON.stringify(p.repos)} repos={p.repos} repo={p.repo} onRepo={p.onRepo} />
        <View style={{ flex: 1 }} />
        {one ? <SupervisorOutbox repo={one} /> : null}
        <RequestsIndicator />
        {compact || p.machine ? null : (
          <IconButton icon="RefreshCw" label={t("common.refresh")} busy={press.refreshing} onPress={press.start} />
        )}
        <MachineButton open={p.machine} onPress={p.onMachine} />
        <IconButton icon="Settings" label={t("settings.board.title")} pressed={p.settings} onPress={p.onSettings} />
      </View>
      <Tabs a11y={t("shell.tabsA11y")} value={p.view} onChange={p.onView}
        options={[{ value: "reviews", label: t("shell.tab.reviews"), count: badge }, { value: "agents", label: t("shell.tab.agents") }, { value: "tasks", label: t("shell.tab.tasks") }, { value: "stats", label: t("shell.tab.stats") }, { value: "docs", label: t("shell.tab.docs") }, { value: "apm", label: t("shell.tab.apm") }]} />
    </View>
  );
}
