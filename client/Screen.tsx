import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import {
  copyText, FlatList, Icon, Loading, Markdown, Modal, ScrollView, SettingsCard, SettingsInput, SettingsRow, SettingsSection,
  TextInput, useToast, type ToastApi,
} from "@getpaseo/plugin/client/ui";
import { type QueryClient, useIsFetching, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AccessibilityInfo, ActivityIndicator, Platform, Pressable, RefreshControl, Text, View,
  type ScrollView as NativeScrollView, type TextInput as NativeTextInput, type ViewStyle,
} from "react-native";
import {
  approvePr, blockedLabel, selfApprovePr, keyOf, repoName, unblockProblem, unblockTarget, boardIssues, boardPrs, commentIssue, configSchema, getConfig, GH_SIGNED_OUT, listRepos, moveIssue, prSummary, saveConfig, STALE_HEAD,
  type Config, type Issue, type Pr,
} from "../shared/contracts";
import { Draggable, DropZone } from "./dnd";
import { age, enterChoice, errorText, firstLine, matchesRepo, neededPreview } from "./format";

type C = PluginScreenProps["theme"]["colors"];
// multi: several repositories are on the boards, so cards name their repository.
type Ui = { c: C; compact: boolean; touch: boolean; reduceMotion: boolean; multi: boolean };
type BoardView = "tasks" | "reviews";
type ConfigData = { config: Config; path: string; user: string | null; error: string | null };

const UiContext = createContext<Ui | null>(null);
function useUi(): Ui {
  const ui = useContext(UiContext);
  if (!ui) throw new Error("APM: useUi() called outside UiContext. Render host Modal content through <Sheet>.");
  return ui;
}
const REFRESH_MS = 60_000;
const MONO = Platform.select({ ios: "Menlo", default: "monospace" });
const TABULAR = ["tabular-nums"] as ["tabular-nums"];
const msg = (e: unknown) => errorText(e instanceof Error ? e.message : String(e));
const signedOut = (e: unknown) => msg(e).includes(GH_SIGNED_OUT);
const open = (url: string) => void openExternalUrl(url).catch(() => {});
// react-native-web passes `hovered` to Pressable style functions; RN's types only declare `pressed`.
type PressState = { pressed: boolean; hovered?: boolean };

function useReduceMotion() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    void AccessibilityInfo.isReduceMotionEnabled().then(setOn);
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", setOn);
    return () => sub.remove();
  }, []);
  return on;
}

function useIssues() {
  const list = useRpc(boardIssues);
  return useQuery({ queryKey: ["apm", "issues"], queryFn: () => list({}), refetchInterval: REFRESH_MS });
}
function usePrs(enabled = true) {
  const list = useRpc(boardPrs);
  return useQuery({ queryKey: ["apm", "prs"], queryFn: () => list({}), refetchInterval: REFRESH_MS, enabled });
}

export function ApmScreen({ theme, layout }: PluginScreenProps) {
  const reduceMotion = useReduceMotion();
  const fetchConfig = useRpc(getConfig);
  const cfg = useQuery({ queryKey: ["apm", "config"], queryFn: () => fetchConfig({}) });
  const repos = cfg.data?.config.repos ?? [];
  const configured = repos.length > 0;
  const multi = repos.length > 1;
  const ui = useMemo<Ui>(
    () => ({ c: theme.colors, compact: layout.compact, touch: layout.compact || layout.platform !== "web", reduceMotion, multi }),
    [theme.colors, layout.compact, layout.platform, reduceMotion, multi],
  );
  const c = ui.c;
  const [view, setView] = useState<BoardView>("reviews");
  const [settings, setSettings] = useState(false);
  // The compact column picked per board, kept across board switches.
  const [picked, setPicked] = useState<Record<BoardView, string | undefined>>({ tasks: undefined, reviews: undefined });
  const prs = usePrs(configured);
  // Your own PRs wait on others, not on you.
  // Your own PRs wait on you only when you approve them with a comment (selfApprove).
  const selfApprove = cfg.data?.config.selfApprove ?? "";
  const toReview = prs.data?.prs.filter((p) => p.column === "review" && (!p.mine || !!selfApprove)).length ?? 0;

  let body: ReactNode;
  if (cfg.isLoading) body = <Loading />;
  else if (!cfg.data) body = <View style={{ padding: 16 }}><LoadError what="settings" error={cfg.error} onRetry={() => void cfg.refetch()} /></View>;
  else if (!configured) body = <Onboarding data={cfg.data} onRetry={() => void cfg.refetch()} />;
  else {
    const pick = (k: string) => setPicked((p) => ({ ...p, [view]: k }));
    body = (
      <>
        <Toolbar view={settings ? null : view} repos={repos} toReview={toReview} settings={settings}
          onView={(v) => { setView(v); setSettings(false); }} onSettings={() => setSettings(!settings)} />
        {settings ? <Settings data={cfg.data} onRetry={() => void cfg.refetch()} onDone={() => setSettings(false)} />
          : view === "tasks" ? <TaskBoard states={cfg.data.config.stateLabels} blocked={blockedLabel(cfg.data.config)} unblockTo={unblockTarget(cfg.data.config)} picked={picked.tasks} onPick={pick} />
          : <ReviewBoard selfApprove={selfApprove} picked={picked.reviews} onPick={pick} />}
      </>
    );
  }
  return (
    <UiContext.Provider value={ui}>
      <View style={{ flex: 1, backgroundColor: c.surface0 }}>{body}</View>
    </UiContext.Provider>
  );
}

/* ---------- Toolbar: Tasks | Reviews on the left; repo, refresh and settings on the right ---------- */

function Toolbar(p: { view: BoardView | null; repos: string[]; toReview: number; settings: boolean; onView(v: BoardView): void; onSettings(): void }) {
  const { c, compact } = useUi();
  const qc = useQueryClient();
  const key = ["apm", p.settings ? "config" : p.view === "tasks" ? "issues" : "prs"];
  const fetching = useIsFetching({ queryKey: key }) > 0;
  const segment = (v: BoardView, label: string, count?: number) => {
    const active = p.view === v;
    return (
      <Pressable key={v} accessibilityRole="tab" aria-selected={active} onPress={() => p.onView(v)} hitSlop={compact ? 4 : { top: 4, bottom: 4 }}
        style={({ pressed }) => ({
          height: compact ? 36 : 28, paddingHorizontal: 12, borderRadius: 6, borderWidth: 1, flexDirection: "row", alignItems: "center", gap: 6,
          borderColor: active ? c.border : "transparent", backgroundColor: active ? c.surface0 : "transparent", opacity: pressed ? 0.85 : 1,
        })}>
        <Text style={{ fontSize: 13, fontWeight: active ? "600" : "500", color: active ? c.foreground : c.foregroundMuted }}>{label}</Text>
        {count ? <Text style={{ fontSize: 13, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>{count}</Text> : null}
      </Pressable>
    );
  };
  return (
    <View style={{ height: compact ? 52 : 48, paddingHorizontal: compact ? 12 : 16, flexDirection: "row", alignItems: "center", gap: 8, borderBottomWidth: 1, borderColor: c.border }}>
      <View accessibilityRole="tablist" style={{ flexDirection: "row", backgroundColor: c.surface2, borderRadius: 8, padding: 2 }}>
        {segment("reviews", "Reviews", p.toReview)}
        {segment("tasks", "Tasks")}
      </View>
      <View style={{ flex: 1 }} />
      {compact ? null : (
        p.repos.length > 1 ? <Text accessibilityLabel={p.repos.join(", ")} style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted }}>{p.repos.length} repos</Text> : (
        <Pressable accessibilityRole="link" accessibilityLabel={`Open ${p.repos[0]} on GitHub`} onPress={() => open(`https://github.com/${p.repos[0]}`)}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 32, opacity: pressed ? 0.85 : 1 })}>
          <Text numberOfLines={1} style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted }}>{p.repos[0]}</Text>
          <Icon name="ExternalLink" size={12} color={c.foregroundMuted} />
        </Pressable>
      ))}
      {compact ? null : (
        <IconButton icon="RefreshCw" label="Refresh" busy={fetching} onPress={() => void qc.invalidateQueries({ queryKey: key })} />
      )}
      <IconButton icon="Settings" label="Settings" pressed={p.settings} onPress={p.onSettings} />
    </View>
  );
}

/* ---------- Tasks: columns are state labels; drag (web) or Move swaps the label ---------- */

const NONE = "__none__";

function TaskBoard({ states, blocked, unblockTo, picked, onPick }: {
  states: string[]; blocked: string | null; unblockTo: string | null; picked?: string; onPick(k: string): void;
}) {
  const { c } = useUi();
  const toast = useToast();
  const qc = useQueryClient();
  const key = ["apm", "issues"];
  const q = useIssues();
  const move = useRpc(moveIssue);
  const [drag, setDrag] = useState<{ key: string; from: string | null } | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [picking, setPicking] = useState<Issue | null>(null);
  const [detail, setDetail] = useState<string | null>(null); // key of the blocked issue whose sheet is open
  const [blocking, setBlocking] = useState<{ repo: string; number: number; from: string | null } | null>(null);
  const setState = (v: { repo: string; number: number }, state: string | null) =>
    qc.setQueryData<IssueList>(key, (d) => d && { ...d, issues: d.issues.map((i) => (keyOf(i) === keyOf(v) ? { ...i, state } : i)) });
  const mut = useMutation({
    mutationKey: ISSUE_MOVE,
    mutationFn: (v: MoveVars) => move({ repo: v.repo, number: v.number, to: v.to, reason: v.reason, needed: v.needed }),
    onMutate: async (v) => {
      await qc.cancelQueries({ queryKey: key });
      setState(v, v.to);
    },
    // Roll back only this card, so a second move in flight is not undone with it.
    onError: (e, v) => {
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
  const columns = useMemo(() => {
    const by = new Map<string, Issue[]>([[NONE, []], ...states.map((s) => [s, []] as [string, Issue[]])]);
    for (const i of q.data?.issues ?? []) by.get(i.state ?? NONE)?.push(i);
    return [...by].filter(([s, items]) => s !== NONE || items.length > 0);
  }, [q.data, states]);
  const moveTo = (k: string, to: string) => {
    setDrag(null);
    setHover(null);
    const cur = q.data?.issues.find((i) => keyOf(i) === k);
    if (!cur || cur.state === to || moving.includes(k)) return;
    const v = { repo: cur.repo, number: cur.number, from: cur.state };
    // Entering the blocked state needs a reason and what is needed, posted as a comment before the move.
    if (to === blocked) setBlocking(v);
    else mut.mutate({ ...v, to });
  };

  return (
    <>
      <Board
        noun="issues" width={272} query={q} picked={picked} onPick={onPick}
        cols={columns.map(([state, items]) => ({
          key: state, title: state === NONE ? "No state" : state, items,
          target: !!drag && hover === state && drag.from !== state,
          zone: state === NONE ? undefined : (children: ReactNode) => (
            <DropZone accept={!!drag && drag.from !== state} onDrop={(n) => moveTo(n, state)}
              onHover={(on) => setHover((h) => (on ? state : h === state ? null : h))}>
              {children}
            </DropZone>
          ),
        }))}
        render={(i: Issue) => (
          <IssueCard issue={i} blocked={!!blocked && i.state === blocked} moving={moving.includes(keyOf(i))} onMove={() => setPicking(i)} onOpenBlocked={() => setDetail(keyOf(i))}
            onDragStart={() => setDrag({ key: keyOf(i), from: i.state })} onDragEnd={() => { setDrag(null); setHover(null); }} />
        )}
      />
      <Sheet title={picking ? `Move #${picking.number}` : "Move"} open={!!picking} onOpenChange={(o) => { if (!o) setPicking(null); }} contentContainerStyle={{ padding: 8, gap: 0 }}>
          {states.map((s) => <PickRow key={s} label={s} current={picking?.state === s} onPress={() => { const k = keyOf(picking!); setPicking(null); moveTo(k, s); }} />)}
      </Sheet>
      <BlockedSheet issue={q.data?.issues.find((i) => keyOf(i) === detail) ?? null} unblockTo={unblockTo} setState={setState} onClose={() => setDetail(null)} />
      <BlockDialog target={blocking} onClose={() => setBlocking(null)}
        submit={(reason, needed) => mut.mutateAsync({ ...blocking!, to: blocked!, reason, needed, inDialog: true })} />
    </>
  );
}

// Moves and replies both change cards optimistically. Refetch only when the last of them settles; an earlier
// refetch would overwrite cards still moving. Keys share the ["apm", "issue-write"] prefix for that count.
const ISSUE_MOVE = ["apm", "issue-write", "move"];
const ISSUE_REPLY = ["apm", "issue-write", "reply"];
const refetchAfterLastWrite = (qc: QueryClient) =>
  qc.isMutating({ mutationKey: ["apm", "issue-write"] }) <= 1 ? qc.invalidateQueries({ queryKey: ["apm", "issues"] }) : undefined;

type IssueList = { issues: Issue[]; errors: RepoError[] };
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
  useEffect(() => {
    if (number !== null) return;
    setReason(""); setNeeded(""); setBusy(false); setError(null);
    setResets((n) => n + 1); // remount the uncontrolled fields empty for the next open
  }, [number]);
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

// One choice in a host Modal list (Move sheet, repository picker). The current choice is checked and inert.
function PickRow({ label, current, onPress, detail }: { label: string; current: boolean; onPress(): void; detail?: ReactNode }) {
  const { c, compact } = useUi();
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected: current, disabled: current }} disabled={current} onPress={onPress}
      style={(s) => ({
        minHeight: compact ? 48 : 44, paddingHorizontal: 16, borderRadius: 6, flexDirection: "row", alignItems: "center", gap: 8,
        backgroundColor: !current && ((s as PressState).pressed || (s as PressState).hovered) ? c.surface2 : "transparent",
      })}>
      <Text numberOfLines={1} style={{ flex: 1, fontSize: 14, fontWeight: "500", color: current ? c.foregroundMuted : c.foreground }}>{label}</Text>
      {detail}
      {current ? <Icon name="Check" size={16} color={c.foregroundMuted} /> : null}
    </Pressable>
  );
}

function IssueCard(p: { issue: Issue; blocked: boolean; moving: boolean; onMove(): void; onOpenBlocked(): void; onDragStart(): void; onDragEnd(): void }) {
  const { c, compact, reduceMotion, multi } = useUi();
  const { issue } = p;
  return (
    <Draggable id={keyOf(issue)} reduceMotion={reduceMotion} onStart={p.onDragStart} onEnd={p.onDragEnd}>
      <Card>
        <TitleLink title={issue.title} url={issue.url} label={`Open issue ${refOf(issue, multi)}`} />
        {p.blocked ? <BlockedPreview issue={issue} onOpen={p.onOpenBlocked} /> : null}
        <View style={{ flexDirection: "row", alignItems: "center", minHeight: 24 }}>
          <Meta label={`${refOf(issue, multi)}, updated ${age(issue.updatedAt)} ago`}>{tagOf(issue, multi)}#{issue.number} · {age(issue.updatedAt)}</Meta>
          <View style={{ flex: 1 }} />
          {p.moving ? <Meta>Moving…</Meta> : (
            <Pressable accessibilityRole="button" accessibilityLabel={`Move #${issue.number}`} onPress={p.onMove}
              hitSlop={compact ? 10 : 6}
              style={(s) => ({
                height: 24, paddingHorizontal: 6, borderRadius: 6, flexDirection: "row", alignItems: "center", gap: 2,
                backgroundColor: (s as PressState).pressed || (s as PressState).hovered ? c.surface2 : "transparent",
              })}>
              <Text style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted }}>Move</Text>
              <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
            </Pressable>
          )}
        </View>
      </Card>
    </Draggable>
  );
}

// Blocked card preview: what the issue is (first line of its body, muted), then what is needed. Opens the sheet.
function BlockedPreview({ issue, onOpen }: { issue: Issue; onOpen(): void }) {
  const { c, touch, multi } = useUi();
  const about = issue.context ? firstLine(issue.context) : "";
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Blocked ${refOf(issue, multi)}: read and reply`} onPress={onOpen}
      style={(s) => ({
        minHeight: touch ? 44 : 36, paddingLeft: 10, paddingRight: 4, borderLeftWidth: 2, borderColor: c.border, flexDirection: "row", alignItems: "center", gap: 6,
        backgroundColor: (s as PressState).pressed || (s as PressState).hovered ? c.surface2 : "transparent",
      })}>
      <View style={{ flex: 1, gap: 2 }}>
        {about ? <Text numberOfLines={1} style={{ fontSize: 12, lineHeight: 16, color: c.foregroundMuted }}>{about}</Text> : null}
        <Text numberOfLines={2} style={{ fontSize: 13, lineHeight: 18, color: issue.blocker ? c.foreground : c.foregroundMuted }}>
          {issue.blocker ? neededPreview(issue.blocker.body) : "No reason given"}
        </Text>
      </View>
      <Icon name="ChevronRight" size={14} color={c.foregroundMuted} />
    </Pressable>
  );
}

// The issue's opening for context, the full blocker comment, and two replies: "Reply" leaves the label to the
// repository's own automation, "Reply & unblock" also moves the card to the configured unblock state.
// Hooks stay out here: on native the Modal content renders in a portal host, where only UiContext is re-provided
// (by Sheet). The reply input is uncontrolled, so re-renders from background refreshes never write into it.
function BlockedSheet({ issue, unblockTo, onClose, setState }: {
  issue: Issue | null; unblockTo: string | null; onClose(): void; setState(v: { repo: string; number: number }, state: string | null): void;
}) {
  const { c, multi } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const comment = useRpc(commentIssue);
  const draft = useRef("");
  const [hasText, setHasText] = useState(false);
  const [forKey, setForKey] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [resets, setResets] = useState(0); // bumped after a send, to remount the input empty
  // A draft survives an accidental dismiss of the same issue, not a switch to another.
  if (issue && keyOf(issue) !== forKey) {
    setForKey(keyOf(issue));
    draft.current = "";
    setHasText(false);
    setMore(false);
  }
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
          <Multiline key={`${forKey}-${resets}`} label="Reply" initial={draft.current} minHeight={128} autoFocus={Platform.OS === "web"}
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

/* ---------- Reviews: columns follow my latest verdict ---------- */

const PR_TITLES: Record<Pr["column"], string> = { review: "To review", changes: "Changes requested", approved: "Approved", draft: "Draft" };

function ReviewBoard({ selfApprove, picked, onPick }: { selfApprove: string; picked?: string; onPick(k: string): void }) {
  const q = usePrs();
  const prs = q.data?.prs ?? [];
  return (
    <Board noun="pull requests" width={304} query={q} picked={picked} onPick={onPick}
      cols={(Object.keys(PR_TITLES) as Pr["column"][]).map((col) => ({ key: col, title: PR_TITLES[col], items: prs.filter((p) => p.column === col) }))}
      render={(p: Pr) => <PrCard pr={p} selfApprove={selfApprove} />} />
  );
}

// On your own PRs (GitHub forbids self-approval) the same two-step button posts the selfApprove comment instead.
function PrCard({ pr, selfApprove }: { pr: Pr; selfApprove: string }) {
  const { c, multi } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const summarize = useRpc(prSummary);
  const approve = useRpc(approvePr);
  const approveOwn = useRpc(selfApprovePr);
  const own = pr.mine;
  const [expanded, setExpanded] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const sum = useQuery({ queryKey: ["apm", "summary", pr.repo, pr.number, pr.headSha], queryFn: () => summarize({ repo: pr.repo, number: pr.number }), enabled: expanded });
  const sha = sum.data?.headSha ?? pr.headSha;
  const mut = useMutation({
    mutationFn: () => (own ? approveOwn : approve)({ repo: pr.repo, number: pr.number, headSha: sha }),
    onSuccess: () => toast.show(own ? `Commented ${selfApprove} on #${pr.number}` : `Approved #${pr.number}`, { variant: "success" }),
    onError: (e) => { if (msg(e).includes(STALE_HEAD)) void qc.invalidateQueries({ queryKey: ["apm", "summary", pr.repo, pr.number] }); },
    onSettled: () => { setConfirming(false); void qc.invalidateQueries({ queryKey: ["apm", "prs"] }); },
  });
  useEffect(() => {
    if (!confirming || mut.isPending) return;
    const t = setTimeout(() => setConfirming(false), 5000);
    return () => clearTimeout(t);
  }, [confirming, mut.isPending]);
  const canApprove = (!own || !!selfApprove) && (pr.column === "review" || pr.column === "changes");
  const check = CHECKS[pr.checks];
  const stale = mut.error && msg(mut.error).includes(STALE_HEAD);
  const sha7 = sha.slice(0, 7);

  return (
    <Card>
      <TitleLink title={pr.title} url={pr.url} label={`Open PR ${refOf(pr, multi)}`} />
      <Meta label={`${refOf(pr, multi)} by ${pr.author}, updated ${age(pr.updatedAt)} ago`}>{tagOf(pr, multi)}#{pr.number} · {pr.author} · {age(pr.updatedAt)}</Meta>
      {pr.mine || pr.state || check ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          {pr.mine ? <Text style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted }}>Your PR</Text> : null}
          {pr.state ? (
            <View style={{ backgroundColor: c.surface2, borderRadius: 4, paddingHorizontal: 6 }}>
              <Text style={{ fontSize: 12, fontWeight: "500", lineHeight: 20, color: c.foregroundMuted }}>{pr.state}</Text>
            </View>
          ) : null}
          {check ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name={check.icon} size={14} color={c[check.color]} />
              <Text style={{ fontSize: 12, fontWeight: "500", color: c[check.color] }}>{check.text}</Text>
            </View>
          ) : null}
        </View>
      ) : null}
      {mut.error ? <InlineError text={stale ? STALE_HEAD : msg(mut.error)} onRetry={stale ? undefined : () => mut.mutate()} /> : null}
      <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 8 }}>
        {mut.isPending ? null : confirming ? <Btn kind="quiet" label="Cancel" a11y="Cancel approval" onPress={() => setConfirming(false)} />
          : <Btn kind="quiet" label="Summary" a11y={`Summary of PR #${pr.number}`} iconRight={expanded ? "ChevronUp" : "ChevronDown"} expanded={expanded} onPress={() => setExpanded(!expanded)} />}
        {canApprove ? (
          <Btn kind={confirming || mut.isPending ? "accent" : own ? "primary" : "secondary"} icon={confirming || mut.isPending ? undefined : "Check"} disabled={mut.isPending}
            a11y={confirming ? (own ? `Comment ${selfApprove} on your PR #${pr.number} at commit ${sha7}` : `Approve PR #${pr.number} at commit ${sha7}`) : `Approve PR #${pr.number}`}
            label={mut.isPending ? (own ? "Commenting…" : "Approving…")
              : confirming ? (own ? <>Comment <Text style={{ fontFamily: MONO }}>{selfApprove}</Text></> : <>Approve <Text style={{ fontFamily: MONO }}>{sha7}</Text></>)
              : "Approve"}
            onPress={() => { if (confirming) mut.mutate(); else { mut.reset(); setConfirming(true); } }} />
        ) : null}
      </View>
      {expanded ? (
        <View style={{ borderTopWidth: 1, borderColor: c.border, paddingTop: 12, gap: 12 }}>
          {sum.data ? <Summary pr={pr} data={sum.data} />
            : sum.error ? <InlineError text="Couldn't load summary" onRetry={() => void sum.refetch()} />
            : <View style={{ gap: 8 }}><Bar width="60%" /><Bar width="85%" /></View>}
        </View>
      ) : null}
    </Card>
  );
}

const CHECKS: Record<Pr["checks"], { icon: string; color: "statusSuccess" | "statusDanger" | "statusWarning"; text: string } | null> = {
  pass: { icon: "CircleCheck", color: "statusSuccess", text: "Checks passed" },
  fail: { icon: "CircleX", color: "statusDanger", text: "Checks failed" },
  pending: { icon: "CircleDashed", color: "statusWarning", text: "Checks running" },
  none: null,
};

type SummaryData = { stats: string; checks: string[]; files: string[]; verdict: string | null; body: string };

function Summary({ pr, data }: { pr: Pr; data: SummaryData }) {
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
      <Pressable accessibilityRole="link" onPress={() => open(pr.url)} style={{ flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", minHeight: 24 }}>
        <Text style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted, textDecorationLine: "underline" }}>Open on GitHub</Text>
        <Icon name="ExternalLink" size={12} color={c.foregroundMuted} />
      </Pressable>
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

function Onboarding({ data, onRetry }: { data: ConfigData; onRetry(): void }) {
  const { c, compact } = useUi();
  const toast = useToast();
  const qc = useQueryClient();
  const save = useRpc(saveConfig);
  const [repos, setRepos] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const mut = useMutation({
    mutationFn: (config: Config) => save(config),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["apm"] }),
    onError: (e) => setError(msg(e)),
  });
  const connect = () => {
    if (!repos.length) return setError("Choose a repository");
    const parsed = configSchema.safeParse({ ...data.config, repos });
    if (!parsed.success) return setError("Use owner/name");
    setError(null);
    mut.mutate(parsed.data);
  };
  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingTop: compact ? 48 : 96, paddingHorizontal: 16, paddingBottom: 24 }}>
      <View style={{ width: "100%", maxWidth: 420, alignSelf: "center", gap: 16 }}>
        <Text accessibilityRole="header" style={{ fontSize: 20, fontWeight: "600", color: c.foreground }}>Choose a repository</Text>
        <View style={{ gap: 8 }}>
          <RepoField value={repos} invalid={!!error} tall onChange={(r) => { setRepos(r); setError(null); }} />
          {error ? <InlineError text={error} /> : null}
        </View>
        <Btn kind="accent" label={mut.isPending ? "Connecting…" : "Connect"} a11y="Connect repository" full disabled={!data.user || mut.isPending} onPress={connect} />
        {data.user ? <Identity user={data.user} />
          : data.error ? <Banner text={data.error} onRetry={onRetry} />
          : <GhBanner toast={toast} />}
      </View>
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

// Form field per config path; the blocked settings are nested in the config but flat in the form.
const FIELDS = ["repos", "ghUser", "ghPath", "stateLabels", "verdictPattern", "blocked.label", "blocked.markerPattern", "blocked.template", "blocked.unblockTo", "selfApprove"] as const;
type Field = (typeof FIELDS)[number];

function Settings({ data, onRetry, onDone }: { data: ConfigData; onRetry(): void; onDone(): void }) {
  const { c, compact } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const save = useRpc(saveConfig);
  const { blocked } = data.config;
  const form = useRef<Record<Exclude<Field, "repos">, string>>({
    ghUser: data.config.ghUser, ghPath: data.config.ghPath, verdictPattern: data.config.verdictPattern,
    stateLabels: data.config.stateLabels.join(", "),
    "blocked.label": blocked.label, "blocked.markerPattern": blocked.markerPattern, "blocked.template": blocked.template, "blocked.unblockTo": blocked.unblockTo,
    selfApprove: data.config.selfApprove,
  });
  const [repos, setRepos] = useState(data.config.repos);
  // A stale "Unblock to" from a hand edit is shown up front; reads fall back to the default target meanwhile.
  const [errors, setErrors] = useState<Partial<Record<Field | "other", string>>>(() => {
    const problem = unblockProblem(data.config);
    return problem ? { "blocked.unblockTo": problem } : {};
  });
  const mut = useMutation({
    mutationFn: (config: Config) => save(config),
    onSuccess: async (_, saved) => {
      // A new repository must not show the old one's cards while it loads: reset boards to their loading state.
      if (saved.repos.join() !== data.config.repos.join()) {
        await Promise.all(["issues", "prs", "summary"].map((k) => qc.resetQueries({ queryKey: ["apm", k] })));
      }
      await qc.invalidateQueries({ queryKey: ["apm"] });
      toast.show("Settings saved", { variant: "success" });
      onDone();
    },
    onError: (e) => setErrors(msg(e).includes("Repository not found") ? { repos: msg(e) } : { other: msg(e) }),
  });
  const submit = () => {
    const f = form.current;
    const parsed = configSchema.safeParse({
      repos, ghUser: f.ghUser, ghPath: f.ghPath, verdictPattern: f.verdictPattern, selfApprove: f.selfApprove,
      stateLabels: f.stateLabels.split(",").map((s) => s.trim()).filter(Boolean),
      blocked: { label: f["blocked.label"].trim(), markerPattern: f["blocked.markerPattern"], template: f["blocked.template"], unblockTo: f["blocked.unblockTo"].trim() },
    });
    if (!parsed.success) {
      const next: typeof errors = {};
      for (const i of parsed.error.issues) {
        const k = FIELDS.find((f) => f === i.path.slice(0, i.path[0] === "blocked" ? 2 : 1).join(".")) ?? "other";
        next[k] ??= i.message;
      }
      return setErrors(next);
    }
    if (!parsed.data.repos.length) return setErrors({ repos: "Choose at least one repository" });
    const unblock = unblockProblem(parsed.data);
    if (unblock) return setErrors({ "blocked.unblockTo": unblock });
    setErrors({});
    mut.mutate(parsed.data);
  };
  const input = (k: Exclude<Field, "repos">, label: string, extra: { placeholder?: string; hint?: string } = {}) => (
    <SettingsInput label={label} initialValue={form.current[k]} error={errors[k]} {...extra}
      onChangeText={(v) => { form.current = { ...form.current, [k]: v }; }} />
  );
  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: compact ? 12 : 16, paddingBottom: 24 }}>
      <View style={{ width: "100%", maxWidth: 600, alignSelf: "center", gap: 24 }}>
        {data.error ? <Banner text={data.error} onRetry={onRetry} /> : !data.user ? <GhBanner toast={toast} /> : null}
        <SettingsSection title="GitHub">
          <SettingsCard>
            <SettingsRow label="Repositories" error={errors.repos}>
              <RepoField value={repos} invalid={!!errors.repos} onChange={setRepos} />
            </SettingsRow>
            <SettingsRow label="Signed in as">
              {data.user ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c.statusSuccess }} />
                  <Text style={{ fontSize: 13, color: c.foreground }}>{data.user}</Text>
                </View>
              ) : <Text style={{ fontSize: 13, color: c.foregroundMuted }}>Not signed in</Text>}
            </SettingsRow>
            {input("ghUser", "Account", { placeholder: "Active gh account" })}
            {input("ghPath", "gh path", { placeholder: "gh" })}
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="Board">
          <SettingsCard>
            {input("stateLabels", "State labels", { hint: "Comma-separated, in column order" })}
            {input("verdictPattern", "Verdict pattern")}
            {input("blocked.label", "Blocked label", { hint: "One of the state labels; cards there wait on you" })}
            {input("blocked.markerPattern", "Blocker marker", { hint: "Regex for the comment's first line" })}
            {input("selfApprove", "Approve own PRs with comment", { placeholder: "Off", hint: "Posted on your own PRs instead of an approval" })}
            {input("blocked.unblockTo", "Unblock to", { placeholder: "First other column", hint: "Where Reply & unblock moves the card" })}
            <SettingsRow label="Blocker comment" hint="{reason} and {needed} are filled in" error={errors["blocked.template"]}>
              <View style={{ width: 320, maxWidth: "100%", flexShrink: 1 }}>
                <Multiline label="Blocker comment" hideLabel mono initial={blocked.template}
                  onChange={(v) => { form.current = { ...form.current, "blocked.template": v }; }} />
              </View>
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>
        <View style={{ gap: 8 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <Text selectable style={{ flex: 1, minWidth: 160, fontFamily: MONO, fontSize: 12, color: c.foregroundMuted }}>{data.path}</Text>
            <Btn kind="secondary" label="Cancel" a11y="Cancel" onPress={onDone} />
            <Btn kind="accent" label={mut.isPending ? "Saving…" : "Save"} a11y="Save settings" disabled={mut.isPending} onPress={submit} />
          </View>
          {errors.other ? <InlineError text={errors.other} /> : null}
        </View>
      </View>
    </ScrollView>
  );
}

/* ---------- Repository picker: a field that opens a searchable host Modal list ---------- */

function RepoField({ value, invalid, tall, onChange }: { value: string[]; invalid?: boolean; tall?: boolean; onChange(repos: string[]): void }) {
  const { c, touch } = useUi();
  const [open, setOpen] = useState(false);
  const text = value.length === 0 ? "owner/name" : value.length === 1 ? value[0] : `${value.length} repositories`;
  return (
    <>
      <Pressable accessibilityRole="button" accessibilityLabel={value.length ? `Repositories: ${value.join(", ")}. Change` : "Choose repositories"} onPress={() => setOpen(true)}
        style={({ pressed }) => ({
          minHeight: tall || touch ? 44 : 36, paddingHorizontal: 12,
          // Full width on the first-run screen; in a settings row it may shrink so a 320px screen never scrolls sideways.
          ...(tall ? { alignSelf: "stretch" as const } : { width: 240, flexShrink: 1, maxWidth: "100%" as const }),
          borderRadius: 6, borderWidth: 1, flexDirection: "row", alignItems: "center", gap: 8,
          borderColor: invalid ? c.statusDanger : c.border, backgroundColor: c.surface0, opacity: pressed ? 0.85 : 1,
        })}>
        <Text numberOfLines={1} style={{ flex: 1, fontSize: 14, color: value.length ? c.foreground : c.foregroundMuted }}>{text}</Text>
        <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
      </Pressable>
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
  useEffect(() => {
    if (open) setSel(selected);
    else { setSearch(""); setSearchKey((n) => n + 1); }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps -- reset only when the sheet opens or closes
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
        <View style={{ padding: 16, gap: 12 }}><Bar width="60%" /><Bar width="85%" /><Bar width="70%" /></View>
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
    <Pressable accessibilityRole="checkbox" aria-checked={checked} accessibilityLabel={label} onPress={onPress}
      style={(s) => ({
        minHeight: compact ? 48 : 44, paddingHorizontal: 16, borderRadius: 6, flexDirection: "row", alignItems: "center", gap: 12,
        backgroundColor: (s as PressState).pressed || (s as PressState).hovered ? c.surface2 : "transparent",
      })}>
      <Icon name={checked ? "SquareCheck" : "Square"} size={18} color={checked ? c.foreground : c.foregroundMuted} />
      <Text numberOfLines={1} style={{ flex: 1, fontSize: 14, fontWeight: "500", color: c.foreground }}>{label}</Text>
      {detail}
    </Pressable>
  );
}

/* ---------- Board layout: columns side by side (wide) or one column with a pill switcher (compact) ---------- */

type Col<T> = { key: string; title: string; items: T[]; target?: boolean; zone?(children: ReactNode): ReactNode };
type BoardQuery = { isLoading: boolean; isRefetching: boolean; error: unknown; data: { errors: RepoError[] } | undefined; refetch(): unknown };

function Board<T extends { repo: string; number: number }>(p: {
  cols: Col<T>[]; width: number; noun: string; query: BoardQuery; picked?: string; onPick(k: string): void; render(t: T): ReactNode;
}) {
  const { c, compact } = useUi();
  const q = p.query;
  const loading = q.isLoading;
  const repoErrors = q.data?.errors ?? [];
  const error = q.error || repoErrors.length ? (
    <View style={{ padding: compact ? 12 : 16, paddingBottom: 0, gap: 8 }}>
      {q.error ? <LoadError what={p.noun} error={q.error} onRetry={() => void q.refetch()} /> : null}
      {repoErrors.map((e) => <Banner key={e.repo} text={`Couldn't load ${p.noun} from ${e.repo}: ${e.message}`} onRetry={() => void q.refetch()} />)}
    </View>
  ) : null;
  if (!q.data && !loading) return error;
  const count = (col: Col<T>) => (loading ? "–" : String(col.items.length));

  if (compact) {
    const sel = p.cols.find((col) => col.key === p.picked) ?? p.cols[0];
    return (
      <View style={{ flex: 1 }}>
        {error}
        <Pills cols={p.cols} selected={sel?.key} count={count} onPick={p.onPick} />
        <FlatList
          style={{ flex: 1 }}
          data={loading ? [] : sel?.items ?? []}
          keyExtractor={keyOf}
          renderItem={({ item }) => <>{p.render(item)}</>}
          ItemSeparatorComponent={() => <View style={{ height: 8 }} />}
          contentContainerStyle={{ padding: 12 }}
          ListEmptyComponent={loading ? <Skeleton /> : (
            <Text style={{ marginTop: 48, textAlign: "center", fontSize: 13, color: c.foregroundMuted }}>No {p.noun} in {sel?.title}</Text>
          )}
          refreshControl={<RefreshControl refreshing={q.isRefetching && !loading} onRefresh={() => void q.refetch()} tintColor={c.foregroundMuted} />}
        />
      </View>
    );
  }

  return (
    <View style={{ flex: 1 }}>
      {error}
      <ScrollView horizontal style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 16, alignItems: "stretch" }}>
        {p.cols.map((col) => {
          const content = (
            <>
              <View style={{ height: 28, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 4 }}>
                <Text accessibilityRole="header" numberOfLines={1} style={{ flexShrink: 1, fontSize: 13, fontWeight: "600", color: c.foreground }}>{col.title}</Text>
                <Text style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>{count(col)}</Text>
              </View>
              <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 8, paddingTop: 4, paddingBottom: 16 }}>
                {loading ? <Skeleton /> : null}
                {col.target ? <Slot color={c.accent} /> : !loading && !col.items.length ? <Slot color={c.border} /> : null}
                {col.items.map((t) => <View key={keyOf(t)}>{p.render(t)}</View>)}
              </ScrollView>
            </>
          );
          // The 4px bleed and transparent outline are always there, so highlighting never shifts the layout.
          const style: ViewStyle = {
            width: p.width + 8, margin: -4, padding: 3, borderRadius: 12, borderWidth: 1,
            borderColor: col.target ? c.accent : "transparent", backgroundColor: col.target ? c.surface2 : "transparent",
          };
          return <View key={col.key} style={style}>{col.zone ? col.zone(content) : content}</View>;
        })}
      </ScrollView>
    </View>
  );
}

function Pills<T>({ cols, selected, count, onPick }: { cols: Col<T>[]; selected?: string; count(c: Col<T>): string; onPick(k: string): void }) {
  const { c, reduceMotion } = useUi();
  const ref = useRef<NativeScrollView>(null);
  const xs = useRef<Record<string, number>>({});
  const reveal = (animated: boolean) => {
    const x = selected ? xs.current[selected] : undefined;
    if (x !== undefined) ref.current?.scrollTo({ x: Math.max(0, x - 12), animated: animated && !reduceMotion });
  };
  useEffect(() => reveal(true), [selected]);
  return (
    <View style={{ borderBottomWidth: 1, borderColor: c.border }}>
      <ScrollView ref={ref} horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ padding: 12, gap: 8 }}>
        {cols.map((col) => {
          const on = col.key === selected;
          return (
            <Pressable key={col.key} accessibilityRole="tab" aria-selected={on} onPress={() => onPick(col.key)} hitSlop={6}
              onLayout={(e) => { xs.current[col.key] = e.nativeEvent.layout.x; if (on) reveal(false); }}
              style={({ pressed }) => ({
                height: 32, paddingHorizontal: 12, borderRadius: 16, flexDirection: "row", alignItems: "center", gap: 6,
                backgroundColor: on ? c.foreground : c.surface2, opacity: pressed ? 0.85 : 1,
              })}>
              <Text style={{ fontSize: 13, fontWeight: on ? "600" : "500", color: on ? c.surface0 : c.foreground }}>{col.title}</Text>
              <Text style={{ fontSize: 12, fontWeight: "500", color: on ? c.surface0 : c.foregroundMuted, opacity: on ? 0.7 : 1, fontVariant: TABULAR }}>{count(col)}</Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

/* ---------- Small components ---------- */

// Host Modal content renders outside the plugin's React tree on native, so context does not reach it: re-provide it.
// Every host Modal in this plugin goes through Sheet.
function Sheet(p: { title: string; open: boolean; onOpenChange(open: boolean): void; contentContainerStyle?: ViewStyle; children: ReactNode }) {
  const ui = useUi();
  return (
    <Modal title={p.title} open={p.open} onOpenChange={p.onOpenChange}>
      <Modal.Content contentContainerStyle={p.contentContainerStyle}>
        <UiContext.Provider value={ui}>{p.children}</UiContext.Provider>
      </Modal.Content>
    </Modal>
  );
}

function Card({ children }: { children: ReactNode }) {
  const { c } = useUi();
  return <View style={{ backgroundColor: c.surface1, borderRadius: 8, borderWidth: 1, borderColor: c.border, padding: 12, gap: 8 }}>{children}</View>;
}

function TitleLink({ title, url, label }: { title: string; url: string; label: string }) {
  const { c } = useUi();
  return (
    <Pressable accessibilityRole="link" accessibilityLabel={label} onPress={() => open(url)} style={({ pressed }) => ({ opacity: pressed ? 0.85 : 1 })}>
      <Text numberOfLines={3} style={{ fontSize: 14, fontWeight: "500", lineHeight: 20, color: c.foreground }}>{title}</Text>
    </Pressable>
  );
}

function Meta({ children, label }: { children: ReactNode; label?: string }) {
  const { c } = useUi();
  return <Text accessibilityLabel={label} style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>{children}</Text>;
}

// With several repositories a card names its repository: short in the text, owner/name for screen readers.
const refOf = (x: { repo: string; number: number }, multi: boolean) => (multi ? `${x.repo}#${x.number}` : `#${x.number}`);
const tagOf = (x: { repo: string }, multi: boolean) => (multi ? `${x.repo.split("/")[1]} · ` : "");

function Btn(p: {
  kind: "quiet" | "secondary" | "accent" | "primary"; label: ReactNode; a11y: string; onPress(): void;
  icon?: string; iconRight?: string; disabled?: boolean; full?: boolean; expanded?: boolean;
}) {
  const { c, touch } = useUi();
  const fg = p.kind === "accent" ? c.accentForeground : p.kind === "primary" ? c.surface0 : p.kind === "quiet" ? c.foregroundMuted : c.foreground;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={p.a11y} aria-expanded={p.expanded} disabled={p.disabled} onPress={p.onPress}
      hitSlop={touch ? undefined : 2}
      style={(s) => ({
        minHeight: touch || p.full ? 44 : 32, paddingHorizontal: p.kind === "quiet" ? 8 : 12, borderRadius: 6, flexDirection: "row", alignItems: "center",
        justifyContent: "center", gap: 6, alignSelf: p.full ? "stretch" : undefined, opacity: p.disabled ? 0.5 : s.pressed ? 0.85 : 1,
        backgroundColor: p.kind === "accent" ? c.accent : p.kind === "primary" ? c.foreground : p.kind === "secondary" || (s as PressState).hovered ? c.surface2 : "transparent",
      })}>
      {p.icon ? <Icon name={p.icon} size={14} color={fg} /> : null}
      <Text style={{ fontSize: 13, fontWeight: p.kind === "quiet" ? "500" : "600", color: fg }}>{p.label}</Text>
      {p.iconRight ? <Icon name={p.iconRight} size={14} color={fg} /> : null}
    </Pressable>
  );
}

function IconButton(p: { icon: string; label: string; onPress(): void; busy?: boolean; pressed?: boolean }) {
  const { c, touch } = useUi();
  const size = touch ? 40 : 32;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={p.label} aria-pressed={p.pressed} aria-busy={p.busy}
      onPress={p.onPress} hitSlop={2}
      style={(s) => ({
        width: size, height: size, borderRadius: 6, alignItems: "center", justifyContent: "center", opacity: s.pressed ? 0.85 : 1,
        backgroundColor: p.pressed || (s as PressState).hovered ? c.surface2 : "transparent",
      })}>
      {p.busy ? <ActivityIndicator size="small" color={c.foregroundMuted} />
        : <Icon name={p.icon} size={16} color={p.pressed ? c.foreground : c.foregroundMuted} />}
    </Pressable>
  );
}

function Banner({ text, onRetry, children }: { text: string; onRetry?(): void; children?: ReactNode }) {
  const { c } = useUi();
  return (
    <View accessibilityRole="alert" style={{ backgroundColor: c.surface1, borderWidth: 1, borderColor: c.statusDanger, borderRadius: 8, paddingVertical: 10, paddingHorizontal: 12, gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="AlertCircle" size={16} color={c.statusDanger} />
        <Text style={{ flex: 1, fontSize: 13, color: c.foreground }}>{text}</Text>
        {onRetry ? <Btn kind="secondary" label="Retry" a11y="Retry" onPress={onRetry} /> : null}
      </View>
      {children}
    </View>
  );
}

// The toast comes from the caller: this banner also renders inside Sheet, where host hooks are not safe on native.
function GhBanner({ toast }: { toast: ToastApi }) {
  const { c } = useUi();
  const cmd = "gh auth login";
  return (
    <Banner text={GH_SIGNED_OUT}>
      <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: c.surface2, borderRadius: 6, paddingLeft: 8 }}>
        <Text selectable style={{ flex: 1, fontFamily: MONO, fontSize: 12, color: c.foreground }}>{cmd}</Text>
        <IconButton icon="Copy" label="Copy command" onPress={() => void copyText(cmd).then(() => toast.show("Copied"), () => toast.error("Couldn't copy"))} />
      </View>
    </Banner>
  );
}

function LoadError({ what, error, onRetry }: { what: string; error: unknown; onRetry(): void }) {
  const toast = useToast();
  return signedOut(error) ? <GhBanner toast={toast} /> : <Banner text={`Couldn't load ${what}: ${msg(error)}`} onRetry={onRetry} />;
}

function InlineError({ text, onRetry }: { text: string; onRetry?(): void }) {
  const { c } = useUi();
  return (
    <View accessibilityRole="alert" style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
      <Icon name="AlertCircle" size={14} color={c.statusDanger} />
      <Text style={{ flexShrink: 1, fontSize: 12, color: c.statusDanger }}>{text}</Text>
      {onRetry ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Retry" onPress={onRetry} hitSlop={10}>
          <Text style={{ fontSize: 12, fontWeight: "500", color: c.statusDanger, textDecorationLine: "underline" }}>Retry</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function Skeleton() {
  const { c } = useUi();
  return (
    <View style={{ gap: 8 }}>
      <View style={{ height: 76, borderRadius: 8, backgroundColor: c.surface2 }} />
      <View style={{ height: 96, borderRadius: 8, backgroundColor: c.surface2 }} />
    </View>
  );
}

function Bar({ width }: { width: `${number}%` }) {
  const { c } = useUi();
  return <View style={{ height: 12, width, borderRadius: 4, backgroundColor: c.surface2 }} />;
}

function Slot({ color }: { color: string }) {
  return <View style={{ height: 64, borderRadius: 8, borderWidth: 1, borderStyle: "dashed", borderColor: color }} />;
}
