import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { type QueryClient, useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { splitTrackers } from "../shared/trackers";
import { visibleAgents } from "../shared/agents";
import { boardColumns, canMoveTo, DEFAULT_STATES, columnOf, commentIssue, dropTarget, issuePrimaryAction, issueStage, PRIMARY_ACTION_KEYS, refusalText, SHEET_ACTION_KEYS, keyOf, linkedPrForIssue, LIVE_RUN_STATES, closingWorkFor, issueSheetActions, pausedWorkFor, workControls, moveIssue, startWork, toggleManual, workPause, workResume, workingRunForIssue, type Issue, type Pr, type Waiting } from "../shared/contracts";
import { applied } from "./applied";
import { dragReducer, mustCloseSheets, noDrag, noOverlays, overlaysReducer } from "./task-overlays";
import { AlreadyRunningDialog } from "./AlreadyRunningDialog";
import { Draggable, DropZone } from "./dnd";
import { mergeGates } from "./feed-gate";
import { OldDataMark } from "./OldDataMark";
import { FeedGate } from "./FeedGate";
import { moveDirection, recordTravel } from "./motion";
import { Btn, Chip, INPUT_FONT_COMPACT, InlineError, linkKeyDown, MONO, msg, open, PickRow, Sheet, useLastValue, touchBox, useUi, Press, Card, Empty } from "./kit";
import { useLatest } from "./useLatest";
import { Meta, StateMark } from "./Marks";
import { epicPark as epicParkRpc, epicSwitchMode } from "../shared/epic-park";
import { BreakdownLine, EpicLine, useIssueWaiting, WaitingChip } from "./WaitingChip";
import { OpenApmContext, OpenRunsContext, RepoEnginesContext } from "./RepoEngines";
import { AgentRow, AgentsProvider, useCardAgents, useLiveAgentId } from "./Agents";
import { defaultCardInnerWidth, footerFitsAgents, widerLabel } from "./footer-fit";
import { CloseWorkDialog } from "./WorkClose";
import { useHandBack } from "./HandBack";
import { age, firstLine, neededPreview } from "./format";
import { cardTags, showPlannedTag } from "../shared/chips";
import { boardFamilies, type Family } from "./tint";
import { columnTitle, stateShape, type StateShape } from "./state-icon";
import { optical, radius, space, type } from "./tokens";
import { useTasksSource, HighlightContext } from "./board-context";
import { TAB } from "./tab-timings.ts";
import { useTabFirstContent } from "./useTabTiming";
import { Board, refOf, TitleLink, ManualBadge } from "./Board";
import { KeptMark } from "./KeptMark";
import { useT } from "./i18n";
import { useRequests } from "./Requests";

/* ---------- Tasks: columns are state labels; drag (web) or Move swaps the label ---------- */

const NONE = "__none__";
// The Trackers section: epics and standalone split parents, not a state column (it has no drop zone and no state mark).
const TRACKERS = "__trackers__";
const ISSUE_START = ["apm", "issue-start"];

export function TaskBoard({ picked, onPick, openAgent, prs, onOpenReview }: { picked?: string; onPick(k: string): void; openAgent?: (agentId: string) => void; prs: Pr[]; onOpenReview(pr: Pr | null): void }) {
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  // The full list, or the local preview while it has not answered or a read failed (client/board-context.ts).
  const { q, readOnly, snapshotAt, keptAt } = useTasksSource();
  useTabFirstContent(!q.isLoading, { label: TAB.tasks });
  // Columns and the blocked label come from the repositories' own workflow files, through the server.
  // Until they load, the default states give the board its column headers and loading blocks.
  const states = useMemo(() => q.data?.states ?? DEFAULT_STATES, [q.data]);
  // An issue's own repository's states fold its column and decide its moves; the union stands in until they load.
  const statesOf = (i: { repo: string }) => q.data?.repoStates[i.repo] ?? states;
  const blocked = q.data?.blocked ?? null;
  const move = useRpc(moveIssue);
  const start = useRpc(startWork);
  const manualToggle = useRpc(toggleManual);
  const epicPark = useRpc(epicParkRpc);
  const pauseWork = useRpc(workPause);
  const resumeWork = useRpc(workResume);
  // Pause and Resume only record the request: the engine acts at its next tick, and the CLI's words say so.
  const [pausing, setPausing] = useState<string[]>([]);
  // The open sheets and dialogs (client/task-overlays.ts); each holds null while closed.
  const [overlays, dispatch] = useReducer(overlaysReducer, noOverlays);
  const { pickingKey, detail, blocking, closing, alreadyRunning } = overlays;
  const workWrite = (i: Issue, what: "Pause" | "Resume") => {
    const k = keyOf(i);
    setPausing((l) => [...l, k]);
    (what === "Pause" ? pauseWork({ repo: i.repo, issue: i.number }) : resumeWork({ repo: i.repo, issue: i.number }))
      .then((r) => toast.show(t.message(r.msg, r.message) || t(what === "Pause" ? "tasks.pause.requested" : "tasks.resume.requested", { number: i.number }), { variant: "success" }), (e) => toast.error(t(what === "Pause" ? "tasks.pause.failed" : "tasks.resume.failed", { number: i.number, error: msg(e) })))
      .finally(() => { setPausing((l) => l.filter((x) => x !== k)); void qc.invalidateQueries({ queryKey: ["apm", "issues"] }); });
  };
  // A card moves only inside its own repository's lane, so the drag and the hovered cell carry the repository.
  const [{ drag, hover }, dispatchDrag] = useReducer(dragReducer, noDrag);
  // The Move sheet reads the issue from the latest data, so its rows follow a refresh while it is open.
  const picking = useLastValue(q.data?.issues.find((i) => keyOf(i) === pickingKey) ?? null); // kept while the Move sheet fades out
  const engines = useContext(RepoEnginesContext);
  const sheetActions = picking
    ? issueSheetActions(workControls(picking, statesOf(picking), engines.get(picking.repo.toLowerCase()) ?? null, linkedPrForIssue(prs, picking.repo, picking.number) !== null), !!picking.manual)
    : [];
  // An issue gone from a refresh closes the sheet for good, so it does not reopen when the issue comes back.
  if (pickingKey && q.data && !q.data.issues.some((i) => keyOf(i) === pickingKey)) dispatch({ type: "issueGone" });
  const [reveal, setReveal] = useState<{ col: string } | undefined>();
  // Back on the preview (a failed read), no sheet stays open: the preview offers no action.
  // A render-phase dispatch always renders again, even when nothing changes: dispatch only while a sheet is still open.
  if (mustCloseSheets(readOnly, overlays)) dispatch({ type: "closeForPreview" });
  // Every write is recorded to the applied store (client/applied.ts) and shown over the server's list until the server
  // shows it; a refusal drops its own record, so the card is what the server says.
  const manualMut = useMutation({
    mutationKey: ISSUE_MANUAL,
    mutationFn: (v: { repo: string; number: number; manual: boolean }) => manualToggle({ repo: v.repo, kind: "issue", number: v.number, manual: v.manual }),
    onMutate: (v) => applied.issueManual(v, v.manual),
    onError: (e, v, id) => {
      applied.drop(id);
      toast.error(t(v.manual ? "tasks.manual.takeOverFailed" : "tasks.manual.handBackFailed", { number: v.number, error: msg(e) }));
    },
    onSuccess: (_, v) => toast.show(t(v.manual ? "tasks.manual.tookOver" : "tasks.manual.handedBack", { number: v.number }), { variant: "success" }),
    onSettled: () => {
      void refetchAfterLastWrite(qc);
      void qc.invalidateQueries({ queryKey: ["apm", "prs"] });
    },
  });
  const handBack = useHandBack({ onFallback: (target) => manualMut.mutate({ repo: target.repo, number: target.number, manual: false }) });
  const togglingManual = useMutationState({
    filters: { mutationKey: ISSUE_MANUAL, status: "pending" },
    select: (m) => keyOf(m.state.variables as { repo: string; number: number }),
  });
  // The epic switch is never optimistic: the card shows the value the list reports, so a refusal leaves it unchanged.
  const parkMut = useMutation({
    mutationKey: EPIC_PARK,
    mutationFn: (v: { repo: string; number: number; parked: boolean }) => epicPark(v),
    onSuccess: (r, v) => toast.show(t(epicDoneKey(r.changed, v.parked), { number: v.number }), { variant: "success" }),
    onError: (e, v) => toast.error(t(v.parked ? "tasks.epic.parkFailed" : "tasks.epic.releaseFailed", { number: v.number, error: msg(e) })),
    onSettled: () => qc.invalidateQueries({ queryKey: ["apm", "issues"] }),
  });
  const parkingEpics = useMutationState({
    filters: { mutationKey: EPIC_PARK, status: "pending" },
    select: (m) => keyOf(m.state.variables as { repo: string; number: number }),
  });
  const mut = useMutation({
    mutationKey: ISSUE_MOVE,
    mutationFn: (v: MoveVars) => move({ repo: v.repo, number: v.number, to: v.to, reason: v.reason, needed: v.needed }),
    onMutate: (v) => applied.state(v, v.from, v.to),
    // Roll back only this move's own record, so a later move in flight is not undone with it. When a later move holds the
    // card, it did not go back anywhere: only the error shows.
    onError: (e, v, id) => {
      const back = applied.drop(id);
      if (back) recordTravel(keyOf(v), directionOf(v.repo, v.number, v.to, v.from)); // the card travels back the way it came
      if (!v.inDialog) toast.error(back ? t("tasks.move.failedBack", { number: v.number, from: v.from ?? t("tasks.state.none"), error: msg(e) }) : t("tasks.move.failed", { number: v.number, error: msg(e) }));
    },
    onSettled: () => refetchAfterLastWrite(qc),
  });
  const moving = useMutationState({
    filters: { mutationKey: ISSUE_MOVE, status: "pending" },
    select: (m) => keyOf(m.state.variables as MoveVars),
  });
  const startMut = useMutation({
    mutationKey: ISSUE_START,
    mutationFn: (v: { repo: string; issue: number; from: string | null }) => start({ repo: v.repo, issue: v.issue }),
    // Start puts the issue in Working; the card shows it until the server shows that or any other state.
    onMutate: (v) => applied.state({ repo: v.repo, number: v.issue }, v.from, "Working"),
    onSuccess: (r, v, id) => {
      if (r.alreadyRunning) {
        applied.drop(id);
        void qc.invalidateQueries({ queryKey: ["apm", "issues"] });
        dispatch({ type: "showAlreadyRunning", target: {
          repo: v.repo,
          issue: v.issue,
          run: r.run,
          state: r.state,
          agentId: r.agentId,
        } });
        return;
      }
      recordTravel(keyOf({ repo: v.repo, number: v.issue }), 1); // Start now moves the card on to Working
      toast.show(r.message ? t.message(r.msg, r.message) : t("tasks.start.queued", { number: v.issue }), { variant: "success" });
    },
    onError: (e, v, id) => { applied.drop(id); toast.error(t("tasks.start.failed", { number: v.issue, error: msg(e) })); },
  });
  const starting = useMutationState({
    filters: { mutationKey: ISSUE_START, status: "pending" },
    select: (m) => {
      const v = m.state.variables as { repo: string; issue: number };
      return keyOf({ repo: v.repo, number: v.issue });
    },
  });
  // Columns in board order (shared/contracts.ts boardColumns), DesignReview shown in Working.
  const cols = useMemo(() => {
    const each = Object.values(q.data?.repoStates ?? {});
    return boardColumns(...(each.length ? each : [states]));
  }, [q.data, states]);
  const columns = useMemo(() => {
    const by = new Map<string, Issue[]>([[NONE, []], ...cols.map((s) => [s, []] as [string, Issue[]])]);
    // Epics and standalone split parents leave the state columns for the Trackers section, the last one (splitTrackers).
    const { trackers, rest } = splitTrackers(q.data?.issues ?? [], q.data?.blockedLabels ?? []);
    for (const i of rest) by.get(i.state === null ? NONE : columnOf(i.state, q.data?.repoStates[i.repo] ?? states))?.push(i);
    return [...by, [TRACKERS, trackers] as [string, Issue[]]].filter(([s, items]) => (s !== NONE && s !== TRACKERS) || items.length > 0);
  }, [q.data, states, cols]);
  const blockedLabels = useMemo(() => q.data?.blockedLabels ?? [], [q.data]);
  const families = useMemo(() => boardFamilies(cols, blockedLabels), [cols, blockedLabels]);
  // Drag and Move offer only the steps the issue's workflow allows from its state (shared/contracts.ts canMove).
  // Which way a move goes along the columns (null is the No state column).
  const trackerKeys = useMemo(() => new Set(columns.find(([s]) => s === TRACKERS)?.[1].map(keyOf)), [columns]);
  // A tracker card stays in the Trackers section when its state changes, so it travels nowhere.
  const directionOf = (repo: string, number: number, from: string | null, to: string | null) => {
    if (trackerKeys.has(keyOf({ repo, number }))) return 0;
    const own = q.data?.repoStates[repo] ?? states;
    const at = (s: string | null) => columns.findIndex(([col]) => col === (s === null ? NONE : columnOf(s, own)));
    return moveDirection(at(from), at(to));
  };
  const moveTo = (k: string, to: string) => {
    dispatchDrag({ type: "dragEnd" });
    if (readOnly) return;
    const cur = q.data?.issues.find((i) => keyOf(i) === k);
    if (!cur || !canMoveTo(cur.state, to, statesOf(cur)) || moving.includes(k)) return;
    const v = { repo: cur.repo, number: cur.number, from: cur.state };
    recordTravel(k, directionOf(cur.repo, cur.number, cur.state, to)); // where the card is now, so it can travel to its new place
    // Entering the blocked state needs a reason and what is needed, posted as a comment before the move.
    if (to === blocked) dispatch({ type: "askBlock", target: v });
    else mut.mutate({ ...v, to });
  };

  return (
    <AgentsProvider items={q.data?.issues ?? NO_ISSUES} supervisors={q.data?.supervisors ?? NO_SUPERVISORS} openAgent={openAgent}>
      <View style={{ flex: 1 }}>
      <PreviewNote at={snapshotAt} />
      <KeptMark at={keptAt} />
      {/* The cards read the runs and runtime feeds for their actions; one that failed or stalled shows one row with Retry and does not block the board. */}
      {[...engines].map(([k, e]) => {
        const gate = mergeGates(e.feeds?.inbox, e.feeds?.status, e.feeds?.runs, e.feeds?.runtime);
        if (gate?.stale) return <FeedRow key={k}><OldDataMark gate={gate} what={k} /></FeedRow>;
        return gate?.state === "failed" ? <FeedRow key={k}><FeedGate gate={gate} what={t("tasks.feed.runsAndHolds")} /></FeedRow> : null;
      })}
      <Board
        noun="issues" width={272} query={q} picked={picked} onPick={onPick} reveal={reveal}
        empty={<EmptyTasks />}
        cols={columns.map(([state, items]) => state === TRACKERS ? {
          // Not a state: every repository has it, nothing drops in it, and its header and pill carry no state mark.
          key: state, title: t("tasks.trackers"), items, family: null, plain: true,
        } : ({
          key: state, title: state === NONE ? t("tasks.state.none") : columnTitle(state, t), name: state === NONE ? t("tasks.state.none") : state, items, family: families.get(state) ?? null,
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
                onHover={(on) => dispatchDrag({ type: "hover", cell, on })}>
                {children}
              </DropZone>
            );
          },
        }))}
        render={(i: Issue) => (
          <IssueCard issue={i} icon={{ shape: stateShape(i.state === null ? null : columnOf(i.state, statesOf(i)), blockedLabels), family: i.state === null ? null : families.get(columnOf(i.state, statesOf(i))) ?? null, label: i.state === null ? t("tasks.state.none") : columnTitle(columnOf(i.state, statesOf(i)), t) }} states={statesOf(i)} stage={issueStage(i.state, statesOf(i))} working={i.state !== null && columnOf(i.state, statesOf(i)) === "Working"} blocked={!readOnly && !!blocked && i.state === blocked} readOnly={readOnly}
            pausing={pausing.includes(keyOf(i))} onResume={() => workWrite(i, "Resume")}
            parking={parkingEpics.includes(keyOf(i))} onPark={(parked) => parkMut.mutate({ repo: i.repo, number: i.number, parked })}
            moving={moving.includes(keyOf(i))} starting={starting.includes(keyOf(i))} prs={prs} openAgent={openAgent}
            onMove={() => dispatch({ type: "openMove", key: keyOf(i) })} onReady={() => moveTo(keyOf(i), "Ready")} onStart={() => startMut.mutate({ repo: i.repo, issue: i.number, from: i.state })}
            onOpenBlocked={() => dispatch({ type: "openBlocked", key: keyOf(i) })} onOpenReview={onOpenReview}
            onDragStart={() => dispatchDrag({ type: "dragStart", drag: { key: keyOf(i), repo: i.repo, from: i.state, states: statesOf(i) } })} onDragEnd={() => dispatchDrag({ type: "dragEnd" })} />
        )}
      />
      </View>
      <Sheet title={picking ? `#${picking.number}` : t("tasks.move.title")} open={!!pickingKey} onOpenChange={(o) => { if (!o) dispatch({ type: "close", which: "pickingKey" }); }} contentContainerStyle={{ padding: space[2], gap: 0 }}>
          {/* Every column in board order; the card's state is checked, and steps the state machine forbids are disabled. */}
          {picking ? cols.map((s) => (
            <PickRow key={s} label={columnTitle(s, t)} current={picking.state === s} disabled={!pickingKey || !canMoveTo(picking.state, s, statesOf(picking))}
              onPress={() => { const k = keyOf(picking); dispatch({ type: "close", which: "pickingKey" }); setReveal({ col: s }); moveTo(k, s); }} />
          )) : null}
          {/* Then the work actions the card used to carry. The engine comes from this component: the sheet's portal host has no RepoEnginesContext. */}
          {picking ? sheetActions.map((a) => (
            <PickRow key={a.kind} label={t.message({ key: SHEET_ACTION_KEYS[a.kind] }, a.label)} current={false} a11y={`${t.message({ key: SHEET_ACTION_KEYS[a.kind] }, a.label)} #${picking.number}`}
              disabled={((a.kind === "pause" || a.kind === "resume") && pausing.includes(keyOf(picking))) || ((a.kind === "manual" || a.kind === "hand-back") && togglingManual.includes(keyOf(picking)))}
              onPress={() => {
                dispatch({ type: "close", which: "pickingKey" });
                if (a.kind === "pause") workWrite(picking, "Pause");
                else if (a.kind === "resume") workWrite(picking, "Resume");
                else if (a.kind === "close") dispatch({ type: "askClose", target: { repo: picking.repo, issue: picking.number } });
                else if (a.kind === "hand-back") handBack.begin({ repo: picking.repo, number: picking.number, kind: "issue" });
                else manualMut.mutate({ repo: picking.repo, number: picking.number, manual: true });
              }} />
          )) : null}
      </Sheet>
      <BlockedSheet issue={q.data?.issues.find((i) => keyOf(i) === detail) ?? null} onClose={() => dispatch({ type: "close", which: "detail" })} />
      <BlockDialog target={blocking} onClose={() => dispatch({ type: "close", which: "blocking" })}
        submit={(reason, needed) => mut.mutateAsync({ ...blocking!, to: blocked!, reason, needed, inDialog: true })} />
      <CloseWorkDialog target={closing} onClose={() => dispatch({ type: "close", which: "closing" })} onDone={(m) => { toast.show(m, { variant: "success" }); void qc.invalidateQueries({ queryKey: ["apm", "issues"] }); }} />
      <AlreadyRunningDialog target={alreadyRunning} openAgent={openAgent} onClose={() => dispatch({ type: "close", which: "alreadyRunning" })} />{handBack.sheet}
    </AgentsProvider>
  );
}
// The age of the local snapshot the cards come from, while the full list has not answered.
function PreviewNote({ at }: { at: string | null }) {
  const t = useT();
  const { c, compact } = useUi();
  if (!at) return null;
  return (
    <Text accessibilityLabel={t("tasks.snapshot.label")} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, paddingHorizontal: compact ? space[3] : space[4], paddingTop: space[2] }}>
      {t("tasks.snapshot.note", { age: age(at, undefined, t) })}
    </Text>
  );
}
function FeedRow({ children }: { children: ReactNode }) {
  const { compact } = useUi();
  return <View style={{ paddingHorizontal: compact ? space[3] : space[4], paddingTop: space[2] }}>{children}</View>;
}
const NO_ISSUES: Issue[] = [];
export const NO_PRS: Pr[] = [];
export const NO_SUPERVISORS: { repo: string; agentId: string }[] = [];

// Moves and replies both change cards optimistically. Refetch only when the last of them settles; an earlier
// refetch would overwrite cards still moving. Keys share the ["apm", "issue-write"] prefix for that count.
const ISSUE_MOVE = ["apm", "issue-write", "move"];
const ISSUE_REPLY = ["apm", "issue-write", "reply"];
const ISSUE_MANUAL = ["apm", "issue-write", "manual"];
// Not under "issue-write": the epic switch is not optimistic, so it refetches after each write by itself.
const EPIC_PARK = ["apm", "epic-park"];
function epicDoneKey(changed: boolean, parked: boolean) {
  if (!changed) return "tasks.epic.unchanged";
  return parked ? "tasks.epic.parkedDone" : "tasks.epic.releasedDone";
}
const refetchAfterLastWrite = (qc: QueryClient) =>
  qc.isMutating({ mutationKey: ["apm", "issue-write"] }) <= 1 ? qc.invalidateQueries({ queryKey: ["apm", "issues"] }) : undefined;
type MoveVars = { repo: string; number: number; to: string; from: string | null; reason?: string; needed?: string; inDialog?: boolean };

// Stays open while submitting and on failure, so typed text is never lost; errors show inline instead of a toast.
// The body mounts only while a target is set and remounts per target, so each open starts with empty fields.
function BlockDialog({ target, onClose, submit }: {
  target: { repo: string; number: number } | null; onClose(): void; submit(reason: string, needed: string): Promise<unknown>;
}) {
  return target ? <BlockBody key={`${target.repo}#${target.number}`} target={target} onClose={onClose} submit={submit} /> : null;
}

function BlockBody({ target, onClose, submit }: {
  target: { repo: string; number: number }; onClose(): void; submit(reason: string, needed: string): Promise<unknown>;
}) {
  const t = useT();
  const { multi } = useUi();
  const [reason, setReason] = useState("");
  const [needed, setNeeded] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = () => {
    if (!reason.trim() || !needed.trim()) return setError(t("tasks.block.fillBoth"));
    setBusy(true);
    setError(null);
    submit(reason, needed).then(onClose, (e) => { setBusy(false); setError(msg(e)); });
  };
  return (
    <Sheet title={t("tasks.block.title", { ref: refOf(target, multi) })} open onOpenChange={(o) => { if (!o && !busy) onClose(); }} contentContainerStyle={{ gap: space[4] }}>
        <Multiline label={t("tasks.block.reason")} onChange={setReason} />
        <Multiline label={t("tasks.block.needed")} onChange={setNeeded} />
        {error ? <InlineError text={error} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
          <Btn kind="secondary" label={t("common.cancel")} a11y={t("common.cancel")} disabled={busy} onPress={onClose} />
          <Btn kind="accent" label={busy ? t("tasks.block.blocking") : t("tasks.block.button")} a11y={t("tasks.block.a11y", { ref: refOf(target, multi) })} disabled={busy} onPress={go} />
        </View>
    </Sheet>
  );
}

// Uncontrolled on purpose: inside a host Modal on native the content lives in a portal host that receives updates a
// render late, so a controlled `value` could overwrite newer typing (dropped characters, cursor jumps). Remount with
// a new `key` to reset it.
export function Multiline({ label, initial, onChange, hideLabel, mono, minHeight = 88, autoFocus }: {
  label: string; initial?: string; onChange(v: string): void; hideLabel?: boolean; mono?: boolean; minHeight?: number; autoFocus?: boolean;
}) {
  const { c, compact } = useUi();
  let fontSize: number = type.title.fontSize;
  if (mono) fontSize = type.meta.fontSize;
  else if (compact) fontSize = INPUT_FONT_COMPACT;
  return (
    <View style={{ gap: space[1] + optical, alignSelf: "stretch" }}>
      {hideLabel ? null : <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foreground }}>{label}</Text>}
      <TextInput multiline defaultValue={initial} onChangeText={onChange} scrollEnabled accessibilityLabel={label} textAlignVertical="top" autoFocus={autoFocus}
        style={{ minHeight, padding: space[3], borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground,
          fontSize, fontFamily: mono ? MONO : undefined }} />
    </View>
  );
}

function IssueCard(p: {
  issue: Issue; icon: { shape: StateShape; family: Family | null; label: string }; states: string[]; stage: string | null; working: boolean; blocked: boolean; moving: boolean; starting: boolean;
  prs: Pr[]; openAgent?: (agentId: string) => void; pausing: boolean;
  // The card comes from the local preview: no drag, Move or primary action; the title link still opens GitHub.
  readOnly: boolean;
  // An epic's park or release is being written: its switch is disabled until the list is read again.
  parking: boolean;
  onPark(parked: boolean): void;
  onResume(): void;
  onMove(): void; onReady(): void; onStart(): void; onOpenBlocked(): void; onOpenReview(pr: Pr | null): void; onDragStart(): void; onDragEnd(): void;
}) {
  const t = useT();
  const { c, touch, compact, multi } = useUi();
  const { issue, stage } = p;
  const highlight = useContext(HighlightContext);
  const openApm = useContext(OpenApmContext);
  const openRuns = useContext(OpenRunsContext);
  const engine = useContext(RepoEnginesContext).get(issue.repo.toLowerCase()) ?? null;
  const liveAgentId = useLiveAgentId(issue);
  const action = p.readOnly ? null : issuePrimaryAction(issue, p.states, engine);
  const paused = pausedWorkFor(engine?.runtime, issue.number) ?? closingWorkFor(engine?.runtime, issue.number);
  const disabledReason = action?.kind === "start" ? action.disabledReason : null;
  const waiting = useIssueWaiting(issue, paused, disabledReason, p.blocked);
  const primaryDisabled = p.moving || p.starting || p.pausing || Boolean(disabledReason);
  const actionLabel = action ? t.message({ key: PRIMARY_ACTION_KEYS[action.kind] }, action.label) : "";
  const disabledText = disabledReason ? refusalText(disabledReason, t.message) : null;
  let primaryLabel: string | null = null;
  if (action) primaryLabel = action.kind === "start" && p.starting ? t("tasks.card.starting") : actionLabel;
  let primaryA11y = "";
  if (action) {
    primaryA11y = disabledText
      ? t("tasks.card.disabledA11y", { label: actionLabel, number: issue.number, reason: disabledText })
      : `${actionLabel} #${issue.number}`;
  }
  // The one emphasised control: what waits on the maintainer (Review, Answer) is filled, Triage's Ready is outlined, the rest is quiet.
  let emphasis: "filled" | "outline" | "quiet" = "quiet";
  if (action?.kind === "review" || action?.kind === "review-design" || action?.kind === "answer") emphasis = "filled";
  else if (action?.kind === "ready" || action?.kind === "resume") emphasis = "outline";
  const onPrimary = () => {
    if (!action || primaryDisabled) return;
    switch (action.kind) {
      case "resume":
        p.onResume();
        return;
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
          openRuns(issue.repo, run?.run);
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
  const [footerWidth, setFooterWidth] = useState<number | null>(null);
  const onFooterLayout = (e: { nativeEvent: { layout: { width: number } } }) => {
    const w = Math.round(e.nativeEvent.layout.width);
    if (w > 0 && w !== footerWidth) setFooterWidth(w);
  };
  const { list: cardAgentList } = useCardAgents(issue, !p.working);
  const { shown: shownAgents, hidden: hiddenAgents } = visibleAgents(cardAgentList);
  // Measure the wider of the two Move labels, so the AgentRow placement does not change while a move runs.
  let moveLabel: string | null = null;
  if (!p.readOnly) moveLabel = widerLabel(t("tasks.card.move"), t("tasks.card.moving"));
  let detailBlock: ReactNode = null;
  if (issue.epic) {
    detailBlock = (
      <>
        <EpicLine epic={issue.epic} number={issue.number} mode={epicSwitchMode(p.readOnly, p.parking)} onPark={p.onPark} />
        {p.blocked && issue.blocker ? <BlockedPreview issue={issue} onOpen={p.onOpenBlocked} /> : null}
      </>
    );
  } else if ((p.blocked || p.readOnly) && issue.breakdown) {
    detailBlock = <BreakdownLine breakdown={issue.breakdown} />;
  } else if (p.blocked) {
    detailBlock = <BlockedPreview issue={issue} onOpen={p.onOpenBlocked} />;
  }
  const agentsInFooter = footerFitsAgents({
    innerWidth: footerWidth ?? defaultCardInnerWidth(compact),
    numberText: `#${issue.number}`,
    moveLabel,
    primaryLabel: action && primaryLabel ? primaryLabel : null,
    shownAgents: shownAgents.length,
    hiddenAgents: hiddenAgents.length,
    touch,
    compact,
  });
  const footerTarget = touch ? touchBox : { height: 24 };
  const quiet = { ...footerTarget, paddingHorizontal: touch ? space[2] : space[1], borderRadius: radius.control, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space[1] } as const;
  return (
    <Draggable id={keyOf(issue)} disabled={p.readOnly} onStart={p.onDragStart} onEnd={p.onDragEnd}>
      <Card board outlined={highlight === keyOf(issue)}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space[2] }}>
          <View style={{ paddingTop: optical }}><StateMark shape={p.icon.shape} family={p.icon.family} label={p.icon.label} /></View>
          <View style={{ flex: 1 }}><TitleLink title={issue.title} url={issue.url} label={t("tasks.card.openIssue", { ref: refOf(issue, multi) })} /></View>
        </View>
        <IssueTags issue={issue} stage={stage} waiting={waiting} />
        {detailBlock}
        {shownAgents.length > 0 && !agentsInFooter ? (
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <AgentRow item={issue} refText={refOf(issue, multi)} activeOnly={!p.working} />
          </View>
        ) : null}
        <View onLayout={onFooterLayout} style={{ flexDirection: "row", flexWrap: "nowrap", alignItems: "center", gap: space[2], minHeight: 24 }}>
          <Meta label={t("tasks.card.updated", { ref: refOf(issue, multi), age: age(issue.updatedAt) })}>#{issue.number}</Meta>
          <View style={{ flexDirection: "row", flexWrap: "nowrap", justifyContent: "flex-end", alignItems: "center", gap: compact ? space[2] + optical : space[2], marginLeft: "auto", flexShrink: 1, minWidth: 0 }}>
            {agentsInFooter ? <AgentRow item={issue} refText={refOf(issue, multi)} activeOnly={!p.working} /> : null}
            {p.readOnly ? null : (
              <Press accessibilityRole="button" accessibilityLabel={t("tasks.card.moveA11y", { number: issue.number })} disabled={p.moving} onPress={p.onMove}
                hitSlop={touch ? undefined : 4}
                style={{ ...quiet, gap: optical }}>
                <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted, flexShrink: 1 }}>{p.moving ? t("tasks.card.moving") : t("tasks.card.move")}</Text>
                <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
              </Press>
            )}
            {action && primaryLabel ? (
              <Press accessibilityRole="button" accessibilityLabel={primaryA11y} accessibilityState={{ disabled: primaryDisabled }}
                disabled={primaryDisabled} onPress={onPrimary} hitSlop={touch ? undefined : 4}
                title={disabledText ?? undefined}
                style={{ ...footerTarget, alignItems: "center", justifyContent: "center" }}>
                <View style={{
                  height: compact ? 32 : 24, paddingHorizontal: compact ? space[3] : space[2], borderRadius: radius.control, flexDirection: "row", alignItems: "center", justifyContent: "center",
                  backgroundColor: emphasis === "filled" ? c.foreground : "transparent",
                  borderWidth: emphasis === "outline" ? 1 : 0, borderColor: c.foregroundMuted,
                }}>
                  <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: emphasis === "quiet" ? "500" : "600", color: emphasis === "filled" ? c.surface0 : c.foreground }}>{primaryLabel}</Text>
                </View>
              </Press>
            ) : null}
          </View>
        </View>
      </Card>
    </Draggable>
  );
}

// The empty Tasks state: one action that opens the New request sheet. Nothing renders without a Requests provider.
function EmptyTasks() {
  const t = useT();
  const requests = useRequests();
  return (
    <Empty title={t("tasks.empty")}>
      {requests ? <Btn kind="accent" icon="Plus" label={t("requests.compose.title")} a11y={t("requests.compose.title")} onPress={() => requests.compose()} /> : null}
    </Empty>
  );
}

// The tags under the title (docs/design.md 2.2.2): Manual, every priority, size, Design, Planned, stage and wait.
function IssueTags({ issue, stage, waiting }: { issue: Issue; stage: string | null; waiting: Waiting | null }) {
  const t = useT();
  const tags = cardTags(issue.chips, stage);
  const planned = showPlannedTag(issue);
  const hasStaticTags = Boolean(issue.manual || tags.length || planned || stage);
  const staticLabel = [
    ...tags.map((x) => `${x.kind} ${x.text}`),
    ...(planned ? [t("tasks.tags.planned")] : []),
    ...(stage ? [stage] : []),
    ...(issue.manual ? [t("tasks.tags.manualA11y")] : []),
  ].join(", ");
  // One stable tree: WaitingChip is always the second child of this wrapper, so it never remounts when the static tags appear or
  // clear (no second entry spring, and its exit fade still runs). With nothing to show, the wrapper cancels the card's row gap.
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1] + optical, marginTop: hasStaticTags || waiting ? 0 : -(space[2] + optical) }}>
      {hasStaticTags ? (
        <View accessible accessibilityLabel={staticLabel}
          style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1] + optical }}>
          {issue.manual ? <ManualBadge /> : null}
          {tags.map((x) => <Chip key={`${x.kind}:${x.text}`} label={x.text} />)}
          {planned ? <Chip label={t("tasks.tags.planned")} /> : null}
          {stage ? <Chip label={stage} /> : null}
        </View>
      ) : null}
      <WaitingChip waiting={waiting} />
    </View>
  );
}

// Blocked card preview: what the issue is (first line of its body, muted), then what is needed. Opens the sheet.
function BlockedPreview({ issue, onOpen }: { issue: Issue; onOpen(): void }) {
  const t = useT();
  const { c, touch, multi } = useUi();
  const about = issue.context ? firstLine(issue.context) : "";
  return (
    <Press accessibilityRole="button" accessibilityLabel={t("tasks.blockedPreview.a11y", { ref: refOf(issue, multi) })} onPress={onOpen}
      style={{
        minHeight: touch ? 44 : 36, paddingLeft: space[2] + optical, paddingRight: space[1], borderLeftWidth: 2, borderColor: c.border, flexDirection: "row", alignItems: "center", gap: space[1] + optical,
      }}>
      <View style={{ flex: 1, gap: optical }}>
        {about ? <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{about}</Text> : null}
        <Text numberOfLines={2} style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: issue.blocker ? c.foreground : c.foregroundMuted }}>
          {issue.blocker ? neededPreview(issue.blocker.body) : t("tasks.blocked.noReason")}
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
function BlockedSheet({ issue, onClose }: {
  issue: Issue | null; onClose(): void;
}) {
  const t = useT();
  const { c, multi, compact } = useUi();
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
    onMutate: (v) => (v.unblock && unblockTo ? applied.state(v, v.from, unblockTo) : undefined),
    onError: (_e, _v, id) => applied.drop(id),
    onSuccess: ({ movedTo }) => {
      toast.show(movedTo ? t("tasks.reply.doneMoved", { state: movedTo }) : t("tasks.reply.done"), { variant: "success" });
      draft.current = "";
      setSaved("");
      setHasText(false);
      setResets((n) => n + 1);
      onClose();
    },
    onSettled: () => refetchAfterLastWrite(qc),
  });
  // A refused reply keeps its error on `mut`: drop it when another issue opens or the sheet closes, so it never shows on the wrong issue.
  const { reset: resetMut, isPending: mutPending } = mut;
  const mutPendingRef = useLatest(mutPending);
  useEffect(() => { if (!mutPendingRef.current) resetMut(); }, [forKey, closed, resetMut, mutPendingRef]);
  const send = (unblock: boolean) => issue && mut.mutate({ repo: issue.repo, number: issue.number, body: draft.current, unblock, from: issue.state });
  const b = issue?.blocker;
  const long = !!issue?.context && (issue.context.length > 320 || issue.context.split("\n").length > 6);
  return (
    <Sheet title={issue ? `${issue.title} ${refOf(issue, multi)}` : t("tasks.blocked.title")} open={!!issue} contentContainerStyle={{ gap: space[4] }}
      onOpenChange={(o) => { if (!o && !mut.isPending) { mut.reset(); onClose(); } }}>
      {issue ? (
        <>
          {issue.context ? (
            <View style={{ gap: space[1] }}>
              <View style={{ maxHeight: long && !more ? 120 : undefined, overflow: "hidden" }}><Markdown>{issue.context}</Markdown></View>
              {long ? (
                <Pressable accessibilityRole="button" accessibilityLabel={more ? t("common.showLess") : t("common.showMore")} aria-expanded={more} onPress={() => setMore(!more)} hitSlop={10} style={{ alignSelf: "flex-start", minHeight: 24, justifyContent: "center" }}>
                  <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted, textDecorationLine: "underline" }}>{more ? t("common.showLess") : t("common.showMore")}</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
          <View style={{ gap: space[2], borderTopWidth: issue.context ? 1 : 0, borderColor: c.border, paddingTop: issue.context ? space[4] : 0 }}>
            {b ? (
              <>
                <Meta label={t("tasks.blocked.byA11y", { author: b.author, age: age(b.createdAt) })}>{t("tasks.blocked.by", { author: b.author, age: age(b.createdAt) })}</Meta>
                <Markdown>{b.body}</Markdown>
              </>
            ) : <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("tasks.blocked.noReason")}</Text>}
          </View>
          <Pressable accessibilityRole="link" accessibilityLabel={t("common.openOnGithub")} onPress={() => open(b?.url ?? issue.url)} {...linkKeyDown("link", false, false, () => open(b?.url ?? issue.url))} hitSlop={8}
            style={{ flexDirection: "row", alignItems: "center", gap: space[1], alignSelf: "flex-start", minHeight: 24 }}>
            <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted, textDecorationLine: "underline" }}>{t("common.openOnGithub")}</Text>
            <Icon name="ExternalLink" size={12} color={c.foregroundMuted} />
          </Pressable>
          <Multiline key={`${forKey}-${resets}`} label={t("tasks.reply.label")} initial={saved} minHeight={128} autoFocus={Platform.OS === "web" && !compact}
            onChange={(v) => { draft.current = v; setHasText(!!v.trim()); }} />
          {mut.error ? <InlineError text={msg(mut.error)} /> : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space[2] }}>
            <Btn kind="secondary" label={mut.isPending && !mut.variables?.unblock ? t("tasks.reply.sending") : t("tasks.reply.label")} a11y={t("tasks.reply.a11y", { number: issue.number })}
              disabled={mut.isPending || !hasText} onPress={() => send(false)} />
            {unblockTo ? (
              <Btn kind="primary" label={mut.isPending && mut.variables?.unblock ? t("tasks.reply.sending") : t("tasks.reply.unblock")} a11y={t("tasks.reply.unblockA11y", { number: issue.number, state: unblockTo })}
                disabled={mut.isPending || !hasText} onPress={() => send(true)} />
            ) : null}
          </View>
        </>
      ) : null}
    </Sheet>
  );
}
