import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { type QueryClient, useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { boardColumns, canMoveTo, DEFAULT_STATES, columnOf, commentIssue, dropTarget, issuePrimaryAction, issueStage, keyOf, linkedPrForIssue, LIVE_RUN_STATES, closingWorkFor, issueSheetActions, pausedWorkFor, workControls, moveIssue, startWork, toggleManual, workPause, workResume, workingRunForIssue, type Issue, type Pr } from "../shared/contracts";
import { applied } from "./applied";
import { type AlreadyRunningTarget } from "./startWorkFlow";
import { AlreadyRunningDialog } from "./AlreadyRunningDialog";
import { Draggable, DropZone } from "./dnd";
import { moveDirection, recordTravel } from "./motion";
import { Btn, Chip, INPUT_FONT_COMPACT, InlineError, MONO, msg, open, PickRow, Sheet, useLastValue, useUi, Press, Card, Empty } from "./kit";
import { Meta, StateMark } from "./Marks";
import { BreakdownLine, EpicLine, useIssueWaiting, WaitingChip } from "./WaitingChip";
import { OpenApmContext, OpenRunsContext, RepoEnginesContext } from "./RepoEngines";
import { AgentRow, AgentsProvider, useLiveAgentId } from "./Agents";
import { CloseWorkDialog } from "./WorkClose";
import { useHandBack } from "./HandBack";
import { age, firstLine, neededPreview } from "./format";
import { cardTags } from "../shared/chips";
import { boardFamilies, type Family } from "./tint";
import { columnTitle, stateShape, type StateShape } from "./state-icon";
import { optical, radius, space, type } from "./tokens";
import { useIssues, useIssuePreview, HighlightContext, ReposContext } from "./board-context";
import { issuesShown, issuesView, PREVIEW_MAX_AGE_MS } from "./repo-scope";
import { Board, refOf, TitleLink, ManualBadge } from "./Board";

/* ---------- Tasks: columns are state labels; drag (web) or Move swaps the label ---------- */

const NONE = "__none__";
const ISSUE_START = ["apm", "issue-start"];

export function TaskBoard({ picked, onPick, openAgent, prs, onOpenReview }: { picked?: string; onPick(k: string): void; openAgent?: (agentId: string) => void; prs: Pr[]; onOpenReview(pr: Pr | null): void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const list = useIssues();
  const repo = useContext(ReposContext)[0] ?? "";
  const preview = useIssuePreview(repo);
  // The full list drives every action. While it has not answered or a read failed, the local preview (the engine's
  // snapshot) stands in for it as cards without actions. It expires at the snapshot limit even when no read comes in:
  // a timer renders the screen again then.
  const [now, setNow] = useState(() => Date.now());
  const previewAt = preview.data?.preview ? Date.parse(preview.data.preview.at) : null;
  useEffect(() => {
    if (previewAt === null) return;
    const left = previewAt + PREVIEW_MAX_AGE_MS - Date.now();
    // An already old preview (read again after a long wait) must not be judged by a clock from before: take the time now.
    const t = setTimeout(() => setNow(Date.now()), left <= 0 ? 0 : left + 1000);
    return () => clearTimeout(t);
  }, [previewAt]);
  const view = issuesView({ data: list.data, failed: !!list.error, loading: list.isLoading, repo, preview: preview.data, now });
  // Only a full, error-free list brings the actions: a failed read with no valid preview shows no card either.
  const readOnly = view.kind !== "full";
  const { retry: retryList } = list;
  const { refetch: refetchPreview } = preview;
  // What Board and the rest of this component read: the list, or the preview with the list's error entries kept so its
  // banners show over the cards. Retry reads the config again and the preview again.
  const previewData = view.kind === "preview" ? view.preview : null;
  const listData = list.data;
  const data = useMemo(() => issuesShown(view.kind, previewData, listData, NO_SUPERVISORS), [view.kind, previewData, listData]);
  const q = { ...list, isLoading: view.kind === "loading", data, refetch: () => { void refetchPreview(); return retryList(); } };
  // Columns and the blocked label come from the repositories' own workflow files, through the server.
  // Until they load, the default states give the board its column headers and loading blocks.
  const states = useMemo(() => q.data?.states ?? DEFAULT_STATES, [q.data]);
  // An issue's own repository's states fold its column and decide its moves; the union stands in until they load.
  const statesOf = (i: { repo: string }) => q.data?.repoStates[i.repo] ?? states;
  const blocked = q.data?.blocked ?? null;
  const move = useRpc(moveIssue);
  const start = useRpc(startWork);
  const manualToggle = useRpc(toggleManual);
  const pauseWork = useRpc(workPause);
  const resumeWork = useRpc(workResume);
  // Pause and Resume only record the request: the engine acts at its next tick, and the CLI's words say so.
  const [pausing, setPausing] = useState<string[]>([]);
  const [closing, setClosing] = useState<{ repo: string; issue: number } | null>(null);
  const workWrite = (i: Issue, what: "Pause" | "Resume") => {
    const k = keyOf(i);
    setPausing((l) => [...l, k]);
    (what === "Pause" ? pauseWork({ repo: i.repo, issue: i.number }) : resumeWork({ repo: i.repo, issue: i.number }))
      .then((r) => toast.show((r as { message?: string }).message || `${what} requested for #${i.number}`, { variant: "success" }), (e) => toast.error(`Couldn't ${what.toLowerCase()} #${i.number}. ${msg(e)}`))
      .finally(() => { setPausing((l) => l.filter((x) => x !== k)); void qc.invalidateQueries({ queryKey: ["apm", "issues"] }); });
  };
  // A card moves only inside its own repository's lane, so the drag and the hovered cell carry the repository.
  const [drag, setDrag] = useState<{ key: string; repo: string; from: string | null; states: string[] } | null>(null);
  const [hover, setHover] = useState<string | null>(null); // `${repo}\0${state}`
  // The Move sheet reads the issue from the latest data, so its rows follow a refresh while it is open.
  const [pickingKey, setPicking] = useState<string | null>(null);
  const picking = useLastValue(q.data?.issues.find((i) => keyOf(i) === pickingKey) ?? null); // kept while the Move sheet fades out
  const engines = useContext(RepoEnginesContext);
  const sheetActions = picking
    ? issueSheetActions(workControls(picking, statesOf(picking), engines.get(picking.repo.toLowerCase()) ?? null, linkedPrForIssue(prs, picking.repo, picking.number) !== null), !!picking.manual)
    : [];
  // An issue gone from a refresh closes the sheet for good, so it does not reopen when the issue comes back.
  if (pickingKey && q.data && !q.data.issues.some((i) => keyOf(i) === pickingKey)) setPicking(null);  const [reveal, setReveal] = useState<{ col: string } | undefined>();
  const [detail, setDetail] = useState<string | null>(null); // key of the blocked issue whose sheet is open
  const [blocking, setBlocking] = useState<{ repo: string; number: number; from: string | null } | null>(null);
  const [alreadyRunning, setAlreadyRunning] = useState<AlreadyRunningTarget | null>(null);
  // Back on the preview (a failed read), no sheet stays open: the preview offers no action.
  if (readOnly && (pickingKey || detail || blocking)) { setPicking(null); setDetail(null); setBlocking(null); }
  // Every write is recorded to the applied store (client/applied.ts) and shown over the server's list until the server
  // shows it; a refusal drops its own record, so the card is what the server says.
  const manualMut = useMutation({
    mutationKey: ISSUE_MANUAL,
    mutationFn: (v: { repo: string; number: number; manual: boolean }) => manualToggle({ repo: v.repo, kind: "issue", number: v.number, manual: v.manual }),
    onMutate: (v) => applied.issueManual(v, v.manual),
    onError: (e, v, id) => {
      applied.drop(id);
      toast.error(`Couldn't ${v.manual ? "take over" : "hand back"} #${v.number}. ${msg(e)}`);
    },
    onSuccess: (_, v) => toast.show(v.manual ? `Took over #${v.number} manually` : `Handed #${v.number} back to APM`, { variant: "success" }),
    onSettled: () => {
      void refetchAfterLastWrite(qc);
      void qc.invalidateQueries({ queryKey: ["apm", "prs"] });
    },
  });
  const handBack = useHandBack({ onFallback: (t) => manualMut.mutate({ repo: t.repo, number: t.number, manual: false }) });
  const togglingManual = useMutationState({
    filters: { mutationKey: ISSUE_MANUAL, status: "pending" },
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
      if (back) recordTravel(keyOf(v), directionOf(v.repo, v.to, v.from)); // the card travels back the way it came
      if (!v.inDialog) toast.error(back ? `Couldn't move #${v.number}. Moved back to ${v.from ?? "No state"}. ${msg(e)}` : `Couldn't move #${v.number}. ${msg(e)}`);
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
    onError: (e, v, id) => { applied.drop(id); toast.error(`Couldn't start #${v.issue}. ${msg(e)}`); },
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
    if (readOnly) return;
    const cur = q.data?.issues.find((i) => keyOf(i) === k);
    if (!cur || !canMoveTo(cur.state, to, statesOf(cur)) || moving.includes(k)) return;
    const v = { repo: cur.repo, number: cur.number, from: cur.state };
    recordTravel(k, directionOf(cur.repo, cur.state, to)); // where the card is now, so it can travel to its new place
    // Entering the blocked state needs a reason and what is needed, posted as a comment before the move.
    if (to === blocked) setBlocking(v);
    else mut.mutate({ ...v, to });
  };

  return (
    <AgentsProvider items={q.data?.issues ?? NO_ISSUES} supervisors={q.data?.supervisors ?? NO_SUPERVISORS} openAgent={openAgent}>
      <View style={{ flex: 1 }}>
      {previewData ? <PreviewNote at={previewData.at} /> : null}
      <Board
        noun="issues" width={272} query={q} picked={picked} onPick={onPick} reveal={reveal}
        empty={<Empty title="No open issues" />}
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
          <IssueCard issue={i} icon={{ shape: stateShape(i.state === null ? null : columnOf(i.state, statesOf(i)), blockedLabels), family: i.state === null ? null : families.get(columnOf(i.state, statesOf(i))) ?? null, label: i.state === null ? "No state" : columnTitle(columnOf(i.state, statesOf(i))) }} states={statesOf(i)} stage={issueStage(i.state, statesOf(i))} working={i.state !== null && columnOf(i.state, statesOf(i)) === "Working"} blocked={!readOnly && !!blocked && i.state === blocked} readOnly={readOnly}
            pausing={pausing.includes(keyOf(i))} onResume={() => workWrite(i, "Resume")}
            moving={moving.includes(keyOf(i))} starting={starting.includes(keyOf(i))} prs={prs} openAgent={openAgent}
            onMove={() => setPicking(keyOf(i))} onReady={() => moveTo(keyOf(i), "Ready")} onStart={() => startMut.mutate({ repo: i.repo, issue: i.number, from: i.state })}
            onOpenBlocked={() => setDetail(keyOf(i))} onOpenReview={onOpenReview}
            onDragStart={() => setDrag({ key: keyOf(i), repo: i.repo, from: i.state, states: statesOf(i) })} onDragEnd={() => { setDrag(null); setHover(null); }} />
        )}
      />
      </View>
      <Sheet title={picking ? `#${picking.number}` : "Move"} open={!!pickingKey} onOpenChange={(o) => { if (!o) setPicking(null); }} contentContainerStyle={{ padding: space[2], gap: 0 }}>
          {/* Every column in board order; the card's state is checked, and steps the state machine forbids are disabled. */}
          {picking ? cols.map((s) => (
            <PickRow key={s} label={columnTitle(s)} current={picking.state === s} disabled={!pickingKey || !canMoveTo(picking.state, s, statesOf(picking))}
              onPress={() => { const k = keyOf(picking); setPicking(null); setReveal({ col: s }); moveTo(k, s); }} />
          )) : null}
          {/* Then the work actions the card used to carry. The engine comes from this component: the sheet's portal host has no RepoEnginesContext. */}
          {picking ? sheetActions.map((a) => (
            <PickRow key={a.kind} label={a.label} current={false} a11y={`${a.label} #${picking.number}`}
              disabled={((a.kind === "pause" || a.kind === "resume") && pausing.includes(keyOf(picking))) || ((a.kind === "manual" || a.kind === "hand-back") && togglingManual.includes(keyOf(picking)))}
              onPress={() => {
                setPicking(null);
                if (a.kind === "pause") workWrite(picking, "Pause");
                else if (a.kind === "resume") workWrite(picking, "Resume");
                else if (a.kind === "close") setClosing({ repo: picking.repo, issue: picking.number });
                else if (a.kind === "hand-back") handBack.begin({ repo: picking.repo, number: picking.number, kind: "issue" });
                else manualMut.mutate({ repo: picking.repo, number: picking.number, manual: true });
              }} />
          )) : null}
      </Sheet>
      <BlockedSheet issue={q.data?.issues.find((i) => keyOf(i) === detail) ?? null} onClose={() => setDetail(null)} />
      <BlockDialog target={blocking} onClose={() => setBlocking(null)}
        submit={(reason, needed) => mut.mutateAsync({ ...blocking!, to: blocked!, reason, needed, inDialog: true })} />
      <CloseWorkDialog target={closing} onClose={() => setClosing(null)} onDone={(m) => { toast.show(m, { variant: "success" }); void qc.invalidateQueries({ queryKey: ["apm", "issues"] }); }} />
      <AlreadyRunningDialog target={alreadyRunning} openAgent={openAgent} onClose={() => setAlreadyRunning(null)} />{handBack.sheet}
    </AgentsProvider>
  );
}
// The age of the local snapshot the cards come from, while the full list has not answered.
function PreviewNote({ at }: { at: string }) {
  const { c, compact } = useUi();
  return (
    <Text accessibilityLabel="Issues from the local snapshot" style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, paddingHorizontal: compact ? space[3] : space[4], paddingTop: space[2] }}>
      Local snapshot from {age(at)} ago. Actions return when GitHub answers.
    </Text>
  );
}
const NO_ISSUES: Issue[] = [];
export const NO_PRS: Pr[] = [];
export const NO_SUPERVISORS: { repo: string; agentId: string }[] = [];

// Moves and replies both change cards optimistically. Refetch only when the last of them settles; an earlier
// refetch would overwrite cards still moving. Keys share the ["apm", "issue-write"] prefix for that count.
const ISSUE_MOVE = ["apm", "issue-write", "move"];
const ISSUE_REPLY = ["apm", "issue-write", "reply"];
const ISSUE_MANUAL = ["apm", "issue-write", "manual"];
const refetchAfterLastWrite = (qc: QueryClient) =>
  qc.isMutating({ mutationKey: ["apm", "issue-write"] }) <= 1 ? qc.invalidateQueries({ queryKey: ["apm", "issues"] }) : undefined;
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
    <Sheet title={target ? `Block ${refOf(target, multi)}` : "Block"} open={number !== null} onOpenChange={(o) => { if (!o && !busy) onClose(); }} contentContainerStyle={{ gap: space[4] }}>
        <Multiline key={`reason-${resets}`} label="Reason" onChange={setReason} />
        <Multiline key={`needed-${resets}`} label="Needed" onChange={setNeeded} />
        {error ? <InlineError text={error} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
          <Btn kind="secondary" label="Cancel" a11y="Cancel" disabled={busy} onPress={onClose} />
          <Btn kind="accent" label={busy ? "Blocking…" : "Block"} a11y={target ? `Block issue ${refOf(target, multi)}` : "Block"} disabled={busy} onPress={go} />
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
  return (
    <View style={{ gap: space[1] + optical, alignSelf: "stretch" }}>
      {hideLabel ? null : <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foreground }}>{label}</Text>}
      <TextInput multiline defaultValue={initial} onChangeText={onChange} scrollEnabled accessibilityLabel={label} textAlignVertical="top" autoFocus={autoFocus}
        style={{ minHeight, padding: space[3], borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground,
          fontSize: mono ? type.meta.fontSize : compact ? INPUT_FONT_COMPACT : type.title.fontSize, fontFamily: mono ? MONO : undefined }} />
    </View>
  );
}

function IssueCard(p: {
  issue: Issue; icon: { shape: StateShape; family: Family | null; label: string }; states: string[]; stage: string | null; working: boolean; blocked: boolean; moving: boolean; starting: boolean;
  prs: Pr[]; openAgent?: (agentId: string) => void; pausing: boolean;
  // The card comes from the local preview: no drag, Move or primary action; the title link still opens GitHub.
  readOnly: boolean;
  onResume(): void;
  onMove(): void; onReady(): void; onStart(): void; onOpenBlocked(): void; onOpenReview(pr: Pr | null): void; onDragStart(): void; onDragEnd(): void;
}) {
  const { c, compact, multi } = useUi();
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
  const primaryLabel = action ? (action.kind === "start" && p.starting ? "Starting…" : action.label) : null;
  const primaryA11y = action
    ? disabledReason
      ? `${action.label} #${issue.number} disabled: ${disabledReason}`
      : `${action.label} #${issue.number}`
    : "";
  // The one emphasised control: what waits on the maintainer (Review, Answer) is filled, Triage's Ready is outlined, the rest is quiet.
  const emphasis = action?.kind === "review" || action?.kind === "review-design" || action?.kind === "answer" ? "filled" : action?.kind === "ready" || action?.kind === "resume" ? "outline" : "quiet";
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
  // 32 high on compact. The gap between footer controls is at least 8, so Move and the primary action use hitSlop 4 (2 on compact) and their hit areas never overlap.
  const quiet = { height: compact ? 32 : 24, paddingHorizontal: space[2], borderRadius: radius.control, flexDirection: "row", alignItems: "center", gap: space[1] } as const;
  return (
    <Draggable id={keyOf(issue)} disabled={p.readOnly} onStart={p.onDragStart} onEnd={p.onDragEnd}>
      <Card board outlined={highlight === keyOf(issue)}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space[2] }}>
          <View style={{ paddingTop: optical }}><StateMark shape={p.icon.shape} family={p.icon.family} label={p.icon.label} /></View>
          <View style={{ flex: 1 }}><TitleLink title={issue.title} url={issue.url} label={`Open issue ${refOf(issue, multi)}`} /></View>
        </View>
        <IssueTags issue={issue} />
        {issue.epic ? <><EpicLine epic={issue.epic} />{p.blocked && issue.blocker ? <BlockedPreview issue={issue} onOpen={p.onOpenBlocked} /> : null}</> : p.blocked && issue.breakdown ? <BreakdownLine breakdown={issue.breakdown} /> : p.blocked ? <BlockedPreview issue={issue} onOpen={p.onOpenBlocked} /> : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2], minHeight: 24 }}>
          <Meta shrink label={`${refOf(issue, multi)}, updated ${age(issue.updatedAt)} ago`}>#{issue.number}</Meta>
          {stage ? <Chip label={stage} /> : null}
          <WaitingChip waiting={waiting} />
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", gap: compact ? space[2] + optical : space[2], marginLeft: "auto" }}>
            <AgentRow item={issue} refText={refOf(issue, multi)} activeOnly={!p.working} />
            {p.readOnly ? null : (
              <Press accessibilityRole="button" accessibilityLabel={`Move #${issue.number}`} disabled={p.moving} onPress={p.onMove}
                hitSlop={compact ? 2 : 4}
                style={{ ...quiet, gap: optical }}>
                <StableLabel idle="Move" busy="Moving…" isBusy={p.moving} />
                <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
              </Press>
            )}
            {action && primaryLabel ? (
              <Press accessibilityRole="button" accessibilityLabel={primaryA11y} accessibilityState={{ disabled: primaryDisabled }}
                disabled={primaryDisabled} onPress={onPrimary} hitSlop={compact ? 2 : 4}
                title={disabledReason ?? undefined}
                style={{
                  height: compact ? 32 : 24, paddingHorizontal: compact ? space[3] : space[2] + optical, borderRadius: radius.control, flexDirection: "row", alignItems: "center", justifyContent: "center",
                  backgroundColor: emphasis === "filled" ? c.foreground : "transparent",
                  borderWidth: emphasis === "outline" ? 1 : 0, borderColor: c.foregroundMuted,
                }}>
                <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: emphasis === "quiet" ? "500" : "600", color: emphasis === "filled" ? c.surface0 : c.foreground }}>{primaryLabel}</Text>
              </Press>
            ) : null}
          </View>
        </View>
      </Card>
    </Draggable>
  );
}

// A control label whose busy text never changes the control's width: an invisible copy of the longer label sets the
// width, the shown label sits on top of it.
function StableLabel({ idle, busy, isBusy }: { idle: string; busy: string; isBusy: boolean }) {
  const { c } = useUi();
  const font = { fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted } as const;
  return (
    <View>
      <Text aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ ...font, opacity: 0 }}>{busy.length > idle.length ? busy : idle}</Text>
      <Text numberOfLines={1} style={{ ...font, position: "absolute", left: 0, top: 0 }}>{isBusy ? busy : idle}</Text>
    </View>
  );
}

// The tags under the title (docs/design.md "Design direction", Copy): Manual, every priority, the size and Design; no type or other labels.
function IssueTags({ issue }: { issue: Issue }) {
  const tags = cardTags(issue.chips);
  if (!issue.manual && !tags.length) return null;
  return (
    <View accessible accessibilityLabel={[...tags.map((x) => `${x.kind} ${x.text}`), ...(issue.manual ? ["Manual mode: maintainer-managed"] : [])].join(", ")}
      style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1] + optical }}>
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
        minHeight: touch ? 44 : 36, paddingLeft: space[2] + optical, paddingRight: space[1], borderLeftWidth: 2, borderColor: c.border, flexDirection: "row", alignItems: "center", gap: space[1] + optical,
      }}>
      <View style={{ flex: 1, gap: optical }}>
        {about ? <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{about}</Text> : null}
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
function BlockedSheet({ issue, onClose }: {
  issue: Issue | null; onClose(): void;
}) {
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
    <Sheet title={issue ? `${issue.title} ${refOf(issue, multi)}` : "Blocked"} open={!!issue} contentContainerStyle={{ gap: space[4] }}
      onOpenChange={(o) => { if (!o && !mut.isPending) { mut.reset(); onClose(); } }}>
      {issue ? (
        <>
          {issue.context ? (
            <View style={{ gap: space[1] }}>
              <View style={{ maxHeight: long && !more ? 120 : undefined, overflow: "hidden" }}><Markdown>{issue.context}</Markdown></View>
              {long ? (
                <Pressable accessibilityRole="button" accessibilityLabel={more ? "Show less" : "Show more"} aria-expanded={more} onPress={() => setMore(!more)} hitSlop={10} style={{ alignSelf: "flex-start", minHeight: 24, justifyContent: "center" }}>
                  <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted, textDecorationLine: "underline" }}>{more ? "Show less" : "Show more"}</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
          <View style={{ gap: space[2], borderTopWidth: issue.context ? 1 : 0, borderColor: c.border, paddingTop: issue.context ? space[4] : 0 }}>
            {b ? (
              <>
                <Meta label={`Blocked by ${b.author}, ${age(b.createdAt)} ago`}>Blocked by {b.author} · {age(b.createdAt)}</Meta>
                <Markdown>{b.body}</Markdown>
              </>
            ) : <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>No reason given</Text>}
          </View>
          <Pressable accessibilityRole="link" accessibilityLabel="Open on GitHub" onPress={() => open(b?.url ?? issue.url)} hitSlop={8}
            style={{ flexDirection: "row", alignItems: "center", gap: space[1], alignSelf: "flex-start", minHeight: 24 }}>
            <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted, textDecorationLine: "underline" }}>Open on GitHub</Text>
            <Icon name="ExternalLink" size={12} color={c.foregroundMuted} />
          </Pressable>
          <Multiline key={`${forKey}-${resets}`} label="Reply" initial={saved} minHeight={128} autoFocus={Platform.OS === "web" && !compact}
            onChange={(v) => { draft.current = v; setHasText(!!v.trim()); }} />
          {mut.error ? <InlineError text={msg(mut.error)} /> : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space[2] }}>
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
