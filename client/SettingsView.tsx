import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useReducer, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { Animated, Platform, Text, View, type TextInput as NativeTextInput } from "react-native";
import { boardSettingsDirty, draftingChoice, keepCheckouts, isAutomatic, checkRepos, listRepos, preferencesSet, repoName, requestProviders, settingsSchema, webBoardUrl, type Settings } from "../shared/contracts";
import { availableLanguages, getLanguage, setLanguage, useT, type MessageKey } from "./i18n";
import { applyPreferenceWrite, usePreferences } from "./language";
import { sameName } from "../shared/helpers.mjs";
import { useFocusReturn } from "./useFocusReturn";
import { useEnter } from "./motion";
import { Banner, Btn, GhBanner, INPUT_FONT_COMPACT, InlineError, MONO, msg, PickRow, SettingGroup, SettingInput, SettingRow, Sheet, signedOut, Switch, TABULAR, Tabs, useUi, Press, Skeleton } from "./kit";
import { About } from "./About";
import { ApmConfigPage, PermissionsPage } from "./ApmSettings";
import { LevelKeys, MachineKeys } from "./SettingsLevels";
import { placeOf, SECTIONS, type Group } from "./settings-layout";
import type { SettingsTarget } from "./screen-nav";
import { GitHubGroup } from "./GitHubFlow";
import { refusedField } from "./github-flow";
import { type ConfigData } from "./login";
import { enterChoice, matchesRepo } from "./format";
import { ApmLockup } from "./brand";
import { LiveUpdatesFlow, LiveUpdatesRow } from "./LiveUpdates";
import { boardDraftCount, draftReducer, initialDraft, isValidTimeZone, settingsDirtyCounts, timeZonePatch, type SettingsDirty, type TimeZoneDraft, type TimeZonePatch } from "./settings-draft";
import { contentWidth, optical, radius, space, type } from "./tokens";

/* ---------- Onboarding and Settings ---------- */

// Saves plugin settings after checking every repository is readable with this gh login.
// The refusal is its own class, so the form finds it by type and not by its text (which is in the board language).
class RepoRefusedError extends Error {}
class TimeZoneSaveError extends Error {}

function useSaveSettings(data: ConfigData) {
  const t = useT();
  const check = useRpc(checkRepos);
  return async (next: Settings) => {
    const { missing } = await check({ repos: next.repos, ghUser: next.ghUser, ghPath: next.ghPath });
    if (missing.length) throw new RepoRefusedError(t("settings.board.repoRefused", { repos: missing.join(", ") }));
    await data.save(next);
  };
}

// The entrance plays on the first visit of an app session only.
let onboardingSeen = false;

export function Onboarding({ data, onRetry }: { data: ConfigData; onRetry(): void }) {
  const { c, compact, reduceMotion } = useUi();
  const t = useT();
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
    if (!repos.length) return setError(t("settings.board.chooseOne"));
    const parsed = settingsSchema.safeParse({ ...data.settings, repos });
    if (!parsed.success) return setError(t("settings.board.useOwnerName"));
    setError(null);
    mut.mutate(parsed.data);
  };
  let identityNode = <GhBanner toast={toast} onRetry={onRetry} />;
  if (data.user) identityNode = <Identity user={data.user} />;
  else if (data.error) identityNode = <Banner text={data.error} onRetry={onRetry} />;
  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingTop: compact ? space[7] + space[4] : space[7] + space[7] + space[7], paddingHorizontal: space[4], paddingBottom: space[6] }}>
      <Animated.View style={[enter.style, { width: "100%", maxWidth: 420, alignSelf: "center", gap: space[4] }]}>
        <ApmLockup width={168} />
        <Text accessibilityRole="header" style={{ fontSize: type.heading.fontSize, fontWeight: "600", color: c.foreground }}>{t("settings.board.chooseRepo")}</Text>
        <View style={{ gap: space[2] }}>
          <RepoField value={repos} invalid={!!error} tall onChange={(r) => { setRepos(r); setError(null); }} />
          {error ? <InlineError text={error} /> : null}
        </View>
        <Btn kind="accent" label={mut.isPending ? t("settings.board.connecting") : t("settings.board.connect")} a11y={t("settings.board.connectA11y")} full disabled={!data.user || mut.isPending} onPress={connect} />
        {identityNode}
      </Animated.View>
    </ScrollView>
  );
}

function Identity({ user }: { user: string }) {
  const { c } = useUi();
  const t = useT();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
      <View style={{ width: 8, height: 8, borderRadius: radius.control - optical, backgroundColor: c.statusSuccess }} />
      <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("settings.board.actingAs", { user })}</Text>
    </View>
  );
}

const FIELDS = ["repos", "ghUser", "ghPath"] as const;

// Settings (docs/design.md 9.1): the host's preferences, saved together. What belongs to one repository lives with it: the
// checkout in Stats, the run configuration on the APM configuration page.
type SettingsProps = {
  data: ConfigData; onRetry(): void; repo: string; repos: string[]; onRepo(repo: string): void;
  // A shortcut's group (a nonce, so the same group opens again) and the Back to its opener; a plain open has neither.
  target: { target: SettingsTarget; nonce: number } | null; onBack: (() => void) | null;
  onDirty(dirty: SettingsDirty): void; onStats(): void; onNotifications(): void;
};

// The repository the groups show. One saved repository shows as text; several open a list. A switch goes through the screen's guard.
function RepoSwitch({ repo, repos, onRepo }: { repo: string; repos: string[]; onRepo(repo: string): void }) {
  const { c } = useUi();
  const t = useT();
  const [open, setOpen] = useState(false);
  if (!repo) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
      <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("settings.repo.label")}</Text>
      {repos.length > 1
        ? <Btn kind="secondary" label={repo} iconRight="ChevronDown" a11y={t("settings.repo.a11y", { repo })} onPress={() => setOpen(true)} />
        : <Text selectable style={{ fontFamily: MONO, fontSize: type.body.fontSize, color: c.foreground }}>{repo}</Text>}
      <Sheet title={t("settings.board.chooseRepos")} open={open} onOpenChange={setOpen} contentContainerStyle={{ padding: space[2] }}>
        {repos.map((name) => <PickRow key={name} label={name} current={sameName(name, repo)} onPress={() => { setOpen(false); onRepo(name); }} />)}
      </Sheet>
    </View>
  );
}

// Back to the opener of Settings, or to the About page that opened the Repository group.
function BackButton({ onPress, toAbout }: { onPress: (() => void) | null; toAbout: boolean }) {
  const t = useT();
  if (!onPress) return null;
  return <Btn kind="quiet" icon="ChevronLeft" label={toAbout ? t("settings.backAbout") : t("settings.back")} a11y={toAbout ? t("settings.backAboutA11y") : t("settings.backA11y")} onPress={onPress} />;
}

type Place = ReturnType<typeof placeOf>;
const paneOf = (p: Place): string => (p.group === "machine" ? p.section : p.group);
const GROUPS: Group[] = ["machine", "repo", "kit"];
const GROUP_LABEL: Record<Group, MessageKey> = { machine: "settings.level.machine", repo: "settings.level.repo", kit: "settings.level.kit" };

export function SettingsView({ data, onRetry, repo, repos, onRepo, target, onBack, onDirty, onStats, onNotifications }: SettingsProps) {
  const { c, compact } = useUi();
  const t = useT();
  const pad = compact ? space[3] : space[6];
  // The group and section on screen. A shortcut (a new nonce) moves them; every pane that was shown stays mounted, so a draft
  // (Board preferences, Run settings) survives a switch of group. The profile nonce scrolls Run settings to the selected profile.
  // The screen mounts this view again for each shortcut (its key is the nonce), so the target sets the first place only.
  const [where, setWhere] = useState(() => { const first = placeOf(target?.target ?? null); return { place: first, seen: [paneOf(first)] }; });
  const { place, seen } = where;
  const go = (next: (p: Place) => Place) => setWhere((w) => {
    const to = next(w.place);
    const id = paneOf(to);
    return { place: to, seen: w.seen.includes(id) ? w.seen : [...w.seen, id] };
  });
  // Run settings scrolls to the selected profile (Machine page) or to Capacity (Runs › Change), again on each shortcut.
  const runsFocus = target?.target === "profile" || target?.target === "runs" ? { nonce: target.nonce, to: target.target === "profile" ? "profile" as const : "capacity" as const } : undefined;
  const paneId = paneOf(place);
  const mounted = (id: string) => id === "board" || seen.includes(id);
  const active = (id: string) => paneId === id;
  const pane = (id: string, node: ReactNode) => (mounted(id) ? <View style={{ flex: active(id) ? 1 : 0, display: active(id) ? "flex" : "none" }}>{node}</View> : null);
  const column = (node: ReactNode) => (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[7] }}>
      <View style={{ width: "100%", maxWidth: contentWidth.panel, alignSelf: "center", gap: space[6] }}>{node}</View>
    </ScrollView>
  );
  // About and the Live updates flow (docs/design.md 2.4.2) replace the form while open; it stays mounted, so a draft survives. Back returns focus to the opener.
  // About's Repository values opens the Repository group and parks About (mounted, hidden): Back there shows About again, with focus on the
  // button that opened the group.
  const [about, setAbout] = useState<false | "open" | "parked">(false); const [live, setLive] = useState(false);
  const aboutOpen = about === "open";
  const away = aboutOpen || live;
  const remember = useFocusReturn(about !== false || live);
  const rememberParked = useFocusReturn(about === "parked");
  // About's Fix in Settings: close About, show Board preferences, then scroll to the target group and focus it (no return to the About button).
  const [showGitHub, setShowGitHub] = useState(false);
  const [showWeb, setShowWeb] = useState(false);
  const toBoard = () => go((p) => ({ ...p, group: "machine", section: "board" }));
  const fixGitHub = () => { remember.skip(); setAbout(false); toBoard(); setShowGitHub(true); };
  const fixWeb = () => { remember.skip(); setAbout(false); toBoard(); setShowWeb(true); };
  // Back: a parked About first, then the opener of Settings.
  const back = about === "parked" ? () => setAbout("open") : onBack;
  // Unsaved edits in Board preferences + Time zone and in Run settings; Settings reports both leave and repository-switch counts.
  const boardDirtyRef = useRef(0);
  const runsDirtyRef = useRef(0);
  const syncDirty = useCallback(() => { onDirty(settingsDirtyCounts(boardDirtyRef.current, runsDirtyRef.current)); }, [onDirty]);
  const onBoardDirty = useCallback((n: number) => { boardDirtyRef.current = n; syncDirty(); }, [syncDirty]);
  const onRunsDirty = useCallback((n: number) => { runsDirtyRef.current = n; syncDirty(); }, [syncDirty]);
  useEffect(() => () => onDirty(settingsDirtyCounts(0, 0)), [onDirty]);
  return (
    <View style={{ flex: 1 }}>
      {about !== false ? <View style={{ flex: aboutOpen ? 1 : 0, display: aboutOpen ? "flex" : "none" }}><About pad={pad} repo={repo} onBack={() => setAbout(false)} onFixGitHub={fixGitHub} onFixWeb={fixWeb} onLive={() => { setAbout(false); setLive(true); }} onStats={onStats} onRepository={() => { rememberParked(); setAbout("parked"); go(() => placeOf("repository")); }} /></View> : null}
      {live ? <View style={{ flex: 1 }}><LiveUpdatesFlow data={data} pad={pad} onBack={() => setLive(false)} /></View> : null}
      <View style={{ flex: away ? 0 : 1, display: away ? "none" : "flex" }}>
      <View style={{ width: "100%", maxWidth: contentWidth.panel + pad * 2, alignSelf: "center", paddingHorizontal: pad, paddingTop: space[4], paddingBottom: space[2], gap: space[3] }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
          <BackButton onPress={back} toAbout={about === "parked"} />
          <Text accessibilityRole="header" style={{ flex: 1, fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground }}>{t("settings.board.title")}</Text>
          <Btn kind="quiet" icon="Info" label={t("settings.board.about")} a11y={t("settings.board.aboutA11y")} onPress={() => { remember(); setAbout("open"); }} />
        </View>
        <RepoSwitch repo={repo} repos={repos} onRepo={onRepo} />
        <Tabs a11y={t("settings.level.a11y")} value={place.group} onChange={(group) => go((p) => ({ ...p, group }))}
          options={GROUPS.map((g) => ({ value: g, label: t(GROUP_LABEL[g]) }))} />
        {place.group === "machine" ? (
          <Tabs a11y={t("settings.section.a11y")} value={place.section} onChange={(section) => go((p) => ({ ...p, section }))}
            options={SECTIONS.map((s) => ({ value: s, label: t(`settings.section.${s}` as const) }))} />
        ) : null}
      </View>
      <View style={{ flex: 1 }}>
        {pane("board", <BoardSettings data={data} onRetry={onRetry} pad={pad} repo={repo} onDirty={onBoardDirty} onNotifications={onNotifications} showGitHub={showGitHub} onShownGitHub={() => setShowGitHub(false)} showWeb={showWeb} onShownWeb={() => setShowWeb(false)} onLive={() => { remember(); setLive(true); }} />)}
        {repo ? (
          <>
            {pane("runs", <ApmConfigPage key={repo} repo={repo} focus={runsFocus} onDirty={onRunsDirty} />)}
            {pane("permissions", <PermissionsPage key={repo} repo={repo} />)}
            {pane("sources", column(<MachineKeys key={repo} repo={repo} />))}
            {pane("repo", column(<LevelKeys key={repo} repo={repo} level="repo" />))}
            {pane("kit", column(<LevelKeys key={repo} repo={repo} level="kit" />))}
          </>
        ) : null}
      </View>
      </View>
    </View>
  );
}

// Plugin settings only. Workflow rules are each repository's shared .github/apm.example.yml, shown read-only below them.
// Save is off until something differs from what is saved; it shows Saving, then Saved, and the pane stays open.
function BoardSettings({ data, onRetry, pad, repo, onDirty, onNotifications, onLive, showGitHub, onShownGitHub, showWeb, onShownWeb }: { data: ConfigData; onRetry(): void; pad: number; repo: string; onDirty(n: number): void; onNotifications(): void; onLive(): void; showGitHub: boolean; onShownGitHub(): void; showWeb: boolean; onShownWeb(): void }) {
  const { c } = useUi();
  const t = useT();
  // The GitHub and Web board groups' wrappers: their layout offsets to scroll to and elements to focus (web), once Settings shows again.
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const githubBox = useRef<View>(null);
  const githubY = useRef(0);
  const webBox = useRef<View>(null);
  const webY = useRef(0);
  // Board preferences can be hidden when the request comes (About opened from another group): both groups sit below the first
  // rows, so an offset of 0 means the pane has not been laid out yet. `laid` runs the effect again when a layout arrives.
  const [laid, setLaid] = useState(0);
  useEffect(() => {
    if (!showGitHub || githubY.current <= 0) return;
    const frame = requestAnimationFrame(() => {
      scroller.current?.scrollTo({ y: githubY.current, animated: false });
      if (Platform.OS === "web") (githubBox.current as unknown as { focus?(o?: { preventScroll: boolean }): void } | null)?.focus?.({ preventScroll: true });
      onShownGitHub();
    });
    return () => cancelAnimationFrame(frame);
  }, [showGitHub, onShownGitHub, laid]);
  useEffect(() => {
    if (!showWeb || webY.current <= 0) return;
    const frame = requestAnimationFrame(() => {
      scroller.current?.scrollTo({ y: webY.current, animated: false });
      if (Platform.OS === "web") (webBox.current as unknown as { focus?(o?: { preventScroll: boolean }): void } | null)?.focus?.({ preventScroll: true });
      onShownWeb();
    });
    return () => cancelAnimationFrame(frame);
  }, [showWeb, onShownWeb, laid]);
  const qc = useQueryClient();
  const toast = useToast();
  const save = useSaveSettings(data);
  const setPref = useRpc(preferencesSet);
  const prefs = usePreferences();
  // The edited values, their errors and the keys of the uncontrolled text fields (client/settings-draft.ts).
  const [form, dispatch] = useReducer(draftReducer, data.settings, initialDraft);
  const { ghUser, ghPath, repos, requests, notify, sidebar, web, timeZone, gen, tzGen, errors } = form;
  const webhook = { ...data.settings.webhook, notify };
  const draft = { repos, ghUser, ghPath, requests, webhook, sidebar, web };
  const tzHost = prefs.data?.hostTimeZone;
  const tzZone = prefs.data?.timeZone;
  const tzStored = prefs.data?.timeZoneSource === "settings";
  const tzCurrent = tzHost && tzZone ? { zone: tzZone, host: tzHost, stored: tzStored } : null;
  const boardDirty = boardSettingsDirty(data.settings, draft);
  const tzPatch = timeZonePatch(timeZone, tzCurrent);
  const dirtyCount = boardDraftCount(data.settings, form, tzCurrent);
  const dirty = boardDirty || tzPatch !== null;
  useEffect(() => { onDirty(dirtyCount); }, [dirtyCount, onDirty]);
  useEffect(() => () => onDirty(0), [onDirty]);
  const webUrl = webBoardUrl(web);
  const copyWebUrl = () => void copyText(webUrl).then(() => toast.show(t("common.copied")), () => toast.error(t("common.copyFailed")));
  const mut = useMutation({
    mutationFn: async (req: { board: Settings | null; tz: TimeZonePatch | null }) => {
      if (req.board) await save(req.board);
      if (req.tz) {
        try {
          await setPref(req.tz);
          await applyPreferenceWrite(qc, req.tz);
        } catch (e) {
          const text = t("settings.timeZone.failed", { error: msg(e) });
          if (!req.board) throw new TimeZoneSaveError(text);
          return { board: req.board, tz: req.tz, tzError: text };
        }
      }
      return { board: req.board, tz: req.tz };
    },
    onSuccess: async (res) => {
      if (res.board) {
        // Saving normalizes (trimmed webhook text, no duplicate repositories): show what was stored, so the form is clean
        // again and Save reads Saved. If preferencesSet failed after the board save, keep the Time zone draft and error.
        dispatch({ type: "load", settings: res.board, keepTimeZone: !!res.tzError, errors: res.tzError ? { timeZone: res.tzError } : undefined });
        // A new repository must not show the old one's cards while it loads: reset boards to their loading state.
        if (res.board.repos.join() !== data.settings.repos.join()) {
          await Promise.all(["issues", "prs", "summary", "workflows", "stats"].map((k) => qc.resetQueries({ queryKey: ["apm", k] })));
        }
        await qc.invalidateQueries({ queryKey: ["apm"] });
        if (!res.tzError) toast.show(t("settings.board.saved"), { variant: "success" });
      } else if (res.tz) {
        dispatch({ type: "clearTimeZone" });
        toast.show(res.tz.timeZone === null ? t("settings.timeZone.resetDone") : t("settings.timeZone.saved"), { variant: "success" });
      }
    },
    // A refused repository is the account's or gh path's fault when either changed: the error shows beside that choice (draft kept).
    onError: (e) => {
      if (e instanceof TimeZoneSaveError) return dispatch({ type: "invalid", errors: { timeZone: e.message } });
      dispatch({ type: "invalid", errors: e instanceof RepoRefusedError ? { [refusedField(data.settings, { ghUser, ghPath })]: msg(e) } : { other: msg(e) } });
    },
  });
  const saved = mut.isSuccess && !dirty;
  const submit = () => {
    const next: typeof errors = {};
    let parsedBoard: Settings | null = null;
    if (boardDirty) {
      // The live settings are the base, so a checkout path Stats saved meanwhile is kept, not written back as it was.
      // A removed repository leaves no checkout path behind.
      const parsed = settingsSchema.safeParse({ ...data.settings, repos, ghUser, ghPath, requests, webhook, sidebar, web, statsCheckouts: keepCheckouts(data.settings.statsCheckouts, repos) });
      if (!parsed.success) {
        for (const i of parsed.error.issues) {
          let key: keyof typeof errors = FIELDS.find((f) => f === i.path[0]) ?? "other";
          if (i.path[0] === "web" && i.path[1] === "host") key = "webHost";
          else if (i.path[0] === "web" && i.path[1] === "port") key = "webPort";
          next[key] ??= i.message;
        }
      } else if (!parsed.data.repos.length) {
        next.repos = t("settings.board.chooseAtLeastOne");
      } else {
        parsedBoard = parsed.data;
      }
    }
    if (tzPatch && tzPatch.timeZone !== null && !isValidTimeZone(tzPatch.timeZone)) {
      next.timeZone = t("settings.timeZone.invalid");
    }
    if (Object.keys(next).length) return dispatch({ type: "invalid", errors: next });
    if (!parsedBoard && !tzPatch) return;
    dispatch({ type: "clearErrors" });
    mut.mutate({ board: parsedBoard, tz: tzPatch });
  };
  const discard = () => {
    dispatch({ type: "load", settings: data.settings });
    mut.reset();
  };
  let saveLabel = t("common.save");
  let saveIcon: "Check" | undefined;
  if (mut.isPending) saveLabel = t("settings.board.saving");
  else if (saved) {
    saveLabel = t("common.saved");
    saveIcon = "Check";
  }
  return (
    <View style={{ flex: 1 }}>
      <ScrollView ref={scroller} keyboardShouldPersistTaps="handled" style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[7] }}>
        <View style={{ width: "100%", maxWidth: contentWidth.panel, alignSelf: "center", gap: space[6] }}>
          {data.error ? <Banner text={data.error} onRetry={onRetry} /> : null}
          <SettingGroup title={t("settings.board.repositories")}>
            <View style={{ paddingHorizontal: space[4], paddingVertical: space[3], gap: space[1], alignItems: "flex-start" }}>
              <RepoField value={repos} invalid={!!errors.repos} onChange={(v) => dispatch({ type: "edit", field: "repos", value: v })} />
              {errors.repos ? <InlineError text={errors.repos} /> : null}
            </View>
          </SettingGroup>
          <SettingGroup title={t("settings.board.sidebar")}>
            <SettingRow label={t("settings.board.richSidebar")} inline>
              <Switch label={t("settings.board.richSidebar")} value={sidebar === "rich"} onValueChange={(v) => dispatch({ type: "edit", field: "sidebar", value: v ? "rich" : "lite" })} />
            </SettingRow>
          </SettingGroup>
          <LanguageSettings />
          <TimeZoneSettings host={tzHost} zone={tzZone} stored={tzStored} draft={timeZone} dirty={tzPatch !== null} tzGen={tzGen} error={errors.timeZone} disabled={mut.isPending}
            onChange={(value) => dispatch({ type: "editTimeZone", value, currentZone: tzZone })}
            onReset={() => dispatch({ type: "resetTimeZone", stored: tzStored })} />
          <SettingGroup title={t("settings.live.title")}>
            <LiveUpdatesRow webhook={data.settings.webhook} onOpen={onLive} />
            <SettingRow label={t("settings.board.notifications")} inline note={data.settings.webhook.enabled ? null : <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{t("settings.board.needsLive")}</Text>}>
              <Switch label={t("settings.board.notifications")} value={notify} onValueChange={(v) => dispatch({ type: "edit", field: "notify", value: v })} />
            </SettingRow>
            {repo ? (
              <SettingRow label={t("settings.board.notificationEvents")} trailing={<Btn kind="secondary" label={t("common.open")} a11y={t("settings.board.openNotifications", { repo })} onPress={onNotifications} />}>
                <Text style={{ flexShrink: 1, fontSize: type.body.fontSize, color: c.foregroundMuted }}>{repo}</Text>
              </SettingRow>
            ) : null}
          </SettingGroup>
          <View ref={webBox} tabIndex={-1} role="group" accessibilityLabel={t("settings.web.title")}
            // Settings is display:none while About is open and measures 0 x 0 then: keep the last real offset.
            onLayout={(e) => { if (e.nativeEvent.layout.height > 0) { webY.current = e.nativeEvent.layout.y; setLaid((n) => n + 1); } }}>
            <SettingGroup title={t("settings.web.title")}>
              <SettingRow label={t("settings.web.enable")} inline>
                <Switch label={t("settings.web.enable")} value={web.enabled} onValueChange={(v) => dispatch({ type: "edit", field: "web", value: { ...web, enabled: v } })} />
              </SettingRow>
              <SettingRow label={t("settings.web.listenAddress")} error={errors.webHost}>
                <SettingInput label={t("settings.web.listenAddress")} value={web.host} resetKey={`wh${gen}`} placeholder="127.0.0.1" mono invalid={!!errors.webHost} onChangeText={(v) => dispatch({ type: "edit", field: "web", value: { ...web, host: v } })} />
              </SettingRow>
              <SettingRow label={t("settings.web.port")} error={errors.webPort}>
                <SettingInput label={t("settings.web.port")} value={String(web.port)} resetKey={`wp${gen}`} placeholder="8790" mono keyboardType="numeric" invalid={!!errors.webPort} onChangeText={(v) => dispatch({ type: "edit", field: "web", value: { ...web, port: Number(v) || 0 } })} />
              </SettingRow>
              <SettingRow label={t("settings.web.allowPublic")} inline>
                <Switch label={t("settings.web.allowPublic")} value={web.allowPublic} onValueChange={(v) => dispatch({ type: "edit", field: "web", value: { ...web, allowPublic: v } })} />
              </SettingRow>
              <SettingRow label={t("settings.web.url")} trailing={<Btn kind="secondary" label={t("common.copy")} a11y={t("settings.web.copyUrlA11y")} onPress={copyWebUrl} />}>
                <Text selectable numberOfLines={2} style={{ flexShrink: 1, fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{webUrl}</Text>
              </SettingRow>
            </SettingGroup>
          </View>
          <RequestSettings value={requests} onChange={(v) => dispatch({ type: "edit", field: "requests", value: v })} />
          <View ref={githubBox} tabIndex={-1} role="group" accessibilityLabel={t("settings.board.githubSettings")}
            // Settings is display:none while About is open and measures 0 x 0 then: keep the last real offset.
            onLayout={(e) => { if (e.nativeEvent.layout.height > 0) { githubY.current = e.nativeEvent.layout.y; setLaid((n) => n + 1); } }} style={{ gap: space[6] }}>
            <GitHubGroup data={data} ghUser={ghUser} ghPath={ghPath} gen={gen} errors={errors}
              onUser={(v) => dispatch({ type: "edit", field: "ghUser", value: v })}
              onPath={(v) => dispatch({ type: "edit", field: "ghPath", value: v })} onRetry={onRetry} />
          </View>
        </View>
      </ScrollView>
      <View style={{ borderTopWidth: 1, borderColor: c.border, backgroundColor: c.surface1, paddingHorizontal: pad, paddingVertical: space[3] }}>
        <View style={{ width: "100%", maxWidth: contentWidth.panel, alignSelf: "center", flexDirection: "row", alignItems: "center", gap: space[2] }}>
          <View style={{ flex: 1, minWidth: 0 }}>{errors.other ? <InlineError text={errors.other} /> : null}</View>
          <Btn kind="quiet" label={t("common.discard")} a11y={t("settings.board.discardA11y")} disabled={!dirty || mut.isPending} onPress={discard} />
          <Btn kind="accent" label={saveLabel} icon={saveIcon} a11y={t("settings.board.saveA11y")} disabled={!dirty || mut.isPending} onPress={submit} />
        </View>
      </View>
    </View>
  );
}

// Board language (docs/design.md 2.4.2): a pick saves at once to report.language in settings.yml, outside the Save/Discard draft, then the board
// switches with no reload. The same file sets report.language for every repository on the host.
function LanguageSettings() {
  const t = useT();
  const needsMigration = usePreferences().data?.needsMigration;
  const toast = useToast();
  const qc = useQueryClient();
  const set = useRpc(preferencesSet);
  // `useT` renders this again when the language changes, so this read is current.
  const active = getLanguage();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const languages = availableLanguages();
  const mut = useMutation({
    mutationFn: (language: string) => set({ language }),
    onSuccess: async (_, language) => {
      setLanguage(language);
      await applyPreferenceWrite(qc, { language });
      await qc.invalidateQueries({ queryKey: ["apm"] });
      toast.show(t("settings.language.saved"), { variant: "success" });
    },
    onError: (e) => setError(t("settings.language.failed", { error: msg(e) })),
  });
  const pick = (tag: string) => {
    setOpen(false);
    setError(null);
    if (tag !== active) mut.mutate(tag);
  };
  const current = languages.find((l) => l.tag === active)?.name ?? active;
  return (
    <>
      <SettingGroup title={t("settings.language.title")}>
        <SettingRow label={t("settings.language.row")} error={error ?? (needsMigration ? t("settings.language.migrate") : null)}>
          <Btn kind="secondary" label={current} iconRight="ChevronDown" a11y={t("settings.language.choose")} disabled={mut.isPending} onPress={() => setOpen(true)} />
        </SettingRow>
      </SettingGroup>
      <Sheet title={t("settings.language.row")} open={open} onOpenChange={setOpen} contentContainerStyle={{ padding: space[2] }}>
        {languages.map((l) => <PickRow key={l.tag} label={l.name} current={l.tag === active} onPress={() => pick(l.tag)} />)}
      </Sheet>
    </>
  );
}

// Time zone (docs/design.md 2.4.2): the zone that report.timeZone sets for every repository on the host. Edits and
// host-default resets save or discard through the BoardSettings sticky footer. An older server sends no host zone: the
// group is hidden then. The input keeps what the user types while the preference query polls; without a draft it follows
// the effective zone.
function TimeZoneSettings({ host, zone, stored, draft, dirty, tzGen, error, disabled, onChange, onReset }: {
  host: string | undefined;
  zone: string | undefined;
  stored: boolean;
  draft: TimeZoneDraft;
  dirty: boolean;
  tzGen: number;
  error?: string;
  disabled: boolean;
  onChange(value: string): void;
  onReset(): void;
}) {
  const { c } = useUi();
  const t = useT();
  // A zone that changes in the poll (a CLI set or unset) shows in the input at once whenever the field is not dirty.
  const [base, setBase] = useState(zone);
  if (!dirty && base !== zone) setBase(zone);
  if (!host || !zone) return null;
  const resetDisabled = disabled || draft.kind === "reset" || (!stored && draft.kind === "clean");
  return (
    <SettingGroup title={t("settings.timeZone.title")}>
      <SettingRow label={t("settings.timeZone.row")} error={error}
        trailing={<Btn kind="quiet" label={t("settings.timeZone.reset")} a11y={t("settings.timeZone.resetA11y", { zone: host })} disabled={resetDisabled} onPress={onReset} />}
        note={<Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{stored ? t("settings.timeZone.hostIs", { zone: host }) : t("settings.timeZone.hostDefault", { zone: host })}</Text>}>
        <SettingInput label={t("settings.timeZone.row")} value={draft.kind === "reset" && dirty ? host : zone} resetKey={`tz${tzGen}:${base}`} placeholder={host} mono invalid={!!error}
          onChangeText={onChange} />
      </SettingRow>
    </SettingGroup>
  );
}

// New request (docs/design.md 6.9): which agent drafts issues on this host, and with which model.
function RequestSettings({ value, onChange }: { value: Settings["requests"]; onChange(v: Settings["requests"]): void }) {
  const { c } = useUi();
  const t = useT();
  const list = useRpc(requestProviders);
  const [picking, setPicking] = useState<"provider" | "model" | null>(null);
  const q = useQuery({ queryKey: ["apm", "request-providers", value.provider], queryFn: () => list({ provider: value.provider || undefined }) });
  const providers = q.data?.providers ?? [];
  const automatic = isAutomatic(value);
  const shown = value.provider;
  const label = (id: string) => providers.find((x) => x.id === id)?.label ?? id;
  let modelLabel = t("settings.board.providerDefault");
  if (automatic) modelLabel = t("settings.board.modelWithAgent");
  else if (value.model) modelLabel = q.data?.models.find((m) => m.id === value.model)?.label ?? value.model;
  let agentLabel = label(shown);
  if (automatic) agentLabel = t("settings.board.automatic");
  else if (q.isLoading) agentLabel = "…";
  const text = (s: string, muted?: boolean) => <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.body.fontSize, color: muted ? c.foregroundMuted : c.foreground }}>{s}</Text>;
  return (
    <>
      <SettingGroup title={t("settings.board.draftingTitle")}>
        <SettingRow label={t("settings.board.agent")} error={q.error ? t("settings.board.agentsFailed", { error: msg(q.error) }) : null}>
          <Btn kind="secondary" label={agentLabel} iconRight="ChevronDown" a11y={t("settings.board.chooseAgentA11y")} onPress={() => setPicking("provider")} />
        </SettingRow>
        <SettingRow label={t("settings.board.model")}>
          <Btn kind="secondary" label={modelLabel} iconRight="ChevronDown" a11y={t("settings.board.chooseModelA11y")} disabled={automatic} onPress={() => setPicking("model")} />
        </SettingRow>
      </SettingGroup>
      <Sheet title={picking === "model" ? t("settings.board.model") : t("settings.board.draftingAgent")} open={!!picking} onOpenChange={(o) => { if (!o) setPicking(null); }} contentContainerStyle={{ padding: space[2] }}>
        {picking === "provider" ? [
          // Automatic needs no provider list: it shows even while the list loads or fails.
          <PickRow key="" label={t("settings.board.automatic")} current={automatic} onPress={() => { onChange(draftingChoice(value, { kind: "automatic" })); setPicking(null); }} />,
          ...providers.map((x) => {
            let detail: ReactNode = null;
            if (!x.available) detail = text(t("settings.board.notAvailable"), true);
            else if (!x.mode) detail = text(t("settings.board.noRestrictedMode"), true);
            return (
              <PickRow key={x.id} label={x.label} current={x.id === shown} disabled={!x.available || !x.mode}
                detail={detail}
                onPress={() => { onChange(draftingChoice(value, { kind: "provider", provider: x.id })); setPicking(null); }} />
            );
          }),
        ] : [
          <PickRow key="" label={t("settings.board.providerDefault")} current={!value.model} onPress={() => { onChange(draftingChoice(value, { kind: "model", model: "" })); setPicking(null); }} />,
          ...(q.data?.models ?? []).map((m) => (
            <PickRow key={m.id} label={m.label} current={m.id === value.model} onPress={() => { onChange(draftingChoice(value, { kind: "model", model: m.id })); setPicking(null); }} />
          )),
        ]}
      </Sheet>
    </>
  );
}

/* ---------- Repository picker: a field that opens a searchable host Modal list ---------- */

function RepoField({ value, invalid, tall, onChange }: { value: string[]; invalid?: boolean; tall?: boolean; onChange(repos: string[]): void }) {
  const { c, compact, touch } = useUi();
  const t = useT();
  const [open, setOpen] = useState(false);
  let text = t("settings.board.repoCount", { count: value.length });
  if (value.length === 0) text = "owner/name";
  else if (value.length === 1) text = value[0];
  return (
    <>
      <Press accessibilityRole="button" accessibilityLabel={value.length ? t("settings.board.reposChange", { repos: value.join(", ") }) : t("settings.board.chooseRepos")} onPress={() => setOpen(true)}
        style={{
          minHeight: tall || touch ? 44 : 36, paddingHorizontal: space[3],
          // Full width on the first-run screen; in a settings row it may shrink so a 320px screen never scrolls sideways.
          ...(tall || compact ? { alignSelf: "stretch" as const } : { width: 240, flexShrink: 1, maxWidth: "100%" as const }),
          borderRadius: radius.control, borderWidth: 1, flexDirection: "row", alignItems: "center", gap: space[2],
          borderColor: invalid ? c.statusDanger : c.border, backgroundColor: c.surface0,
        }}>
        <Text numberOfLines={1} style={{ flex: 1, fontSize: type.title.fontSize, color: value.length ? c.foreground : c.foregroundMuted }}>{text}</Text>
        <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
      </Press>
      <RepoPicker open={open} selected={value} onClose={() => setOpen(false)} onDone={(list) => { setOpen(false); onChange(list); }} />
    </>
  );
}

const PICKER_ROWS = 50;

// Multi-select. Changes apply only on Done; dismissing the sheet keeps the previous selection.
// The body mounts only while the sheet is open, so each open starts from `selected` with an empty search.
type RepoPickerProps = { selected: string[]; onClose(): void; onDone(repos: string[]): void };
function RepoPicker({ open, ...p }: RepoPickerProps & { open: boolean }) {
  return open ? <RepoPickerOpen {...p} /> : null;
}

function RepoPickerOpen({ selected, onClose, onDone }: RepoPickerProps) {
  const { c, compact, touch } = useUi();
  const t = useT();
  const toast = useToast();
  const list = useRpc(listRepos);
  const q = useQuery({ queryKey: ["apm", "repos"], queryFn: () => list({}), staleTime: 5 * 60_000 });
  // Uncontrolled like Multiline (see there): `search` only filters the list and never feeds back into the input.
  const [search, setSearch] = useState("");
  const searchRef = useRef<NativeTextInput>(null);
  const [sel, setSel] = useState<string[]>(selected);
  const typed = search.trim();
  const repos = q.data?.repos ?? [];
  const toggle = (name: string) => setSel((s) => (s.includes(name) ? s.filter((x) => x !== name) : [...s, name]));
  // Repositories typed by hand are not in gh's list; keep them visible while selected.
  const extra = sel.filter((n) => !repos.some((r) => r.name === n) && matchesRepo(n, typed));
  const hits = repos.filter((r) => matchesRepo(r.name, typed));
  const shown = hits.slice(0, PICKER_ROWS);
  const known = (n: string) => repos.some((r) => sameName(r.name, n)) || sel.some((x) => sameName(x, n));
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
  let listBody: ReactNode = shown.map((r) => (
    <CheckRow key={r.name} label={r.name} checked={sel.includes(r.name)} onPress={() => toggle(r.name)}
      detail={r.private ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
          <Icon name="Lock" size={12} color={c.foregroundMuted} />
          <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{t("settings.board.private")}</Text>
        </View>
      ) : null} />
  ));
  if (q.isLoading) {
    listBody = <View style={{ padding: space[4], gap: space[2] }}><Skeleton h={56} /><Skeleton h={56} /></View>;
  } else if (q.error) {
    listBody = (
      <View style={{ padding: space[2] }}>
        {signedOut(q.error) ? <GhBanner toast={toast} /> : <InlineError text={t("settings.board.loadReposFailed")} onRetry={() => void q.refetch()} />}
      </View>
    );
  } else if (!hits.length && !manual && !extra.length) {
    listBody = <Text style={{ padding: space[4], textAlign: "center", fontSize: type.body.fontSize, color: c.foregroundMuted }}>{repos.length ? t("settings.board.noMatching") : t("settings.board.noRepos")}</Text>;
  }
  return (
    <Sheet title={t("settings.board.chooseRepos")} open onOpenChange={(o) => { if (!o) onClose(); }} contentContainerStyle={{ padding: space[2], gap: 0 }}>
      <View style={{ padding: space[2], gap: space[2] }}>
        <TextInput ref={searchRef} defaultValue="" onChangeText={setSearch} onSubmitEditing={submit} placeholder={t("settings.board.searchPlaceholder")} accessibilityLabel={t("settings.board.searchA11y")}
          placeholderTextColor={c.foregroundMuted} autoCapitalize="none" autoCorrect={false} autoFocus={!touch} returnKeyType="done"
          style={{ height: 44, paddingHorizontal: space[3], borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground, fontSize: compact ? INPUT_FONT_COMPACT : type.title.fontSize }} />
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
          <Text aria-live="polite" style={{ flex: 1, fontSize: type.body.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{t("settings.board.selected", { count: sel.length })}</Text>
          <Btn kind="accent" label={t("common.done")} a11y={t("settings.board.doneSelected", { count: sel.length })} disabled={!sel.length} onPress={() => onDone(sel)} />
        </View>
      </View>
      {manual ? <PickRow label={t("settings.board.add", { name: typed })} current={false} onPress={() => add(typed)} /> : null}
      {extra.map((n) => <CheckRow key={n} label={n} checked onPress={() => toggle(n)} />)}
      {listBody}
      {hits.length > shown.length ? (
        <Text style={{ padding: space[4], fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{t("settings.board.more", { count: hits.length - shown.length })}</Text>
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
