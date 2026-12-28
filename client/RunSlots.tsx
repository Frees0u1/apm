// The Runs panel (docs/design.md 9.3.1): one group per capacity role, one cell per allowed slot. A run that holds a slot fills a cell;
// a press on a filled cell opens a card (a menu under the cell on wide, a sheet on compact) with the run's facts and two buttons.
import { useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { ago, attentionLabelCount, capacityOverride, cellPlan, endedRuns, formatNonBlockingWait, needsAttention, refText, RUN_FILTERS, runCaption, runPill, runSlots, runsEmpty, slotRuns, slotWhere, startedByText, userWaitSuspendedRuns, type EngineStatus, type FeedGateState, type RoleSlots, type RunFilter, type RunRow } from "../shared/contracts";
import { FeedGate } from "./FeedGate";
import { OldDataMark } from "./OldDataMark";
import { noPanelText } from "./feed-gate";
import { useT, type MessageKey } from "./i18n";
import { useBoardTimeZone } from "./language";
import { Group, Row, Title } from "./panel-kit";
import { RunAvatar, RunPresence, StatePill, runAge } from "./run-ui";
import { AnchoredMenu, Btn, InlineError, Press, Segmented, Sheet, Skeleton, TABULAR, useUi } from "./kit";
import { useAnimatedNumber, usePresence } from "./motion";
import { RunsMore } from "./RunsMore";
import { radius, space, type } from "./tokens";
import { useNow } from "./useNow";

const CELL = 44;
const runName = (r: RunRow) => (r.ref?.pr || r.ref?.issue ? refText(r.ref, r.role) : r.role);
const runWords = (r: RunRow) => (r.title ? `${runName(r)}, ${r.title}` : runName(r));
const nothingKey = (filter: RunFilter): MessageKey => (filter === "attention" ? "runs.empty.attention" : "runs.empty.active");

type More = { count: number; loading: boolean; error: string | null; onPress(): void };
type Section = { rows: RunRow[] | null; loading: boolean; error: string | null; more: number; keptAt?: number | null };
type Props = {
  data: RunRow[] | null; status: EngineStatus | null; me: string | null; more: More;
  // The runs and status feeds' loading gate: a failed or stalled feed shows its error with Retry in place of the skeleton.
  gate?: FeedGateState | null;
  filter: RunFilter; onFilter(f: RunFilter): void;
  attention: Section & { onRetry(): void };
  history: { rows: RunRow[] | null; loading: boolean; error: string | null; kept?: boolean; onRetry(): void };
  onOpen(r: RunRow): void; openAgent?: (agentId: string) => void; onSettings(): void;
};
type Shown = { run: RunRow; anchor: { x: number; y: number; width: number; height: number } | null };

export function RunSlotsPanel(p: Props) {
  const { compact } = useUi();
  const t = useT();
  const { filter } = p;
  const [shown, setShown] = useState<Shown | null>(null);
  const now = useNow(1000);
  const timeZone = useBoardTimeZone();
  // The cells always come from the live feed rows: attention and history sections never move them.
  const slots = useMemo(() => (p.data && p.status?.panel ? runSlots(p.status.panel.capacity, p.data) : null), [p.data, p.status?.panel]);
  // The card follows its run's newest row, and shows no more when the feed no longer lists the run. A compact feed leaves out
  // a finished run that holds no slot: the card of an ended cell then follows the row of the All · 24 h history.
  const live = shown ? p.data?.find((r) => r.run === shown.run.run) ?? p.history.rows?.find((r) => r.run === shown.run.run) ?? null : null;
  // A status with no panel never fills the cells: say why, and no skeleton.
  const noPanel = noPanelText(t, p.status);
  if (noPanel) return <View style={{ gap: space[2] }}><Title text={t("runs.title")} /><InlineError text={t("runs.noPanel", { reason: noPanel })} /></View>;
  if (!p.data || !slots || !p.status?.panel) return <View style={{ gap: space[2] }}><Title text={t("runs.title")} /><FeedGate gate={p.gate} what={t("runs.what")} skeleton={<Skeleton h={132} r={radius.panel} />} /></View>;
  const holding = slotRuns(slots);
  // Before the attention rows arrive, when their read fails, and while rows past the one page stay unread, the live
  // panel's attention count names the filter.
  // A failed first read shows its error with Retry; with kept rows (the last good answer, client/kept-read.ts) the rows stay under it.
  const attentionFailed = !!p.attention.error && ((p.attention.rows ?? []).length === 0 || p.attention.keptAt != null);
  const attentionCount = attentionLabelCount(p.attention.rows, p.attention.error, p.attention.more, p.status.panel.attention ?? 0);
  // Active counts what Active shows: the runs that fill a cell.
  const label = (f: RunFilter) => (
    f === "active"
      ? t("runs.filter.active", { count: holding.size })
      : f === "attention"
        ? t(compact ? "runs.filter.attentionCompact" : "runs.filter.attention", { count: attentionCount })
        : t(compact ? "runs.filter.allCompact" : "runs.filter.all")
  );
  const pills = (
    <View style={{ width: compact ? undefined : 400 }}>
      <Segmented<RunFilter> a11y={t("runs.showA11y")} value={filter} onChange={p.onFilter} options={RUN_FILTERS.map((f): { value: RunFilter; label: string } => ({ value: f, label: label(f) }))} />
    </View>
  );
  const ended = filter === "all" ? endedRuns(p.history.rows ?? [], slots) : [];
  const suspended = userWaitSuspendedRuns(p.data, slots);
  const open = (run: RunRow, anchor: Shown["anchor"]) => setShown((s) => (s && s.run.run === run.run && !compact ? null : { run, anchor }));
  const empty = runsEmpty(filter, attentionCount, holding.size, suspended.length);
  return (
    <View style={{ gap: space[2] }}>
      <OldDataMark gate={p.gate} what={t("runs.what")} />
      <Title text={t("runs.title")} right={compact ? null : pills} />
      {compact ? pills : null}
      {slots.map((s) => (
        <RoleGroup key={s.role} s={s} override={capacityOverride(s.role, p.status!.overrides, now, t, timeZone)} selected={shown?.run.run ?? null} filter={filter}
          onChange={p.onSettings} onOpen={open} />
      ))}
      {filter !== "attention" && suspended.length > 0 ? (
        <SuspendedRuns runs={suspended} now={now} onOpen={p.onOpen} />
      ) : null}
      {empty ? <Muted text={t(nothingKey(filter))} /> : null}
      {filter === "attention" ? (
        <>
          {attentionFailed ? <InlineError text={t("runs.attention.loadFailed", { error: p.attention.error! })} onRetry={p.attention.onRetry} /> : null}
          {p.attention.rows === null ? (
            <Skeleton h={68} r={radius.panel} />
          ) : !empty && (!attentionFailed || p.attention.keptAt != null) ? (
            <Group>
              {p.attention.rows.map((r, i) => (
                <Row key={r.run} first={i === 0} onPress={() => p.onOpen(r)} label={t("runs.attention.openA11y", { run: runWords(r), state: runPill(r.state, r, t).word })}>
                  <View style={{ flexDirection: "row", gap: space[3], alignItems: "center" }}>
                    <RunAvatar r={r} />
                    <AttentionText r={r} now={now} />
                    <StatePill state={r.state} run={r} />
                  </View>
                </Row>
              ))}
            </Group>
          ) : null}
        </>
      ) : null}
      {filter === "all" ? (
        <View style={{ gap: space[2] }}>
          <Ended runs={ended} selected={shown?.run.run ?? null} onOpen={open} />
          {p.history.rows === null ? <Skeleton h={68} r={radius.panel} /> : null}
          {p.history.error && ((p.history.rows ?? []).length === 0 || p.history.kept) ? (
            <InlineError text={t("runs.history.loadFailed", { error: p.history.error })} onRetry={p.history.onRetry} />
          ) : null}
          <RunsMore {...p.more} />
        </View>
      ) : null}
      {p.status.panel.stale ? <StaleLine /> : null}
      {shown && live ? <Card run={live} where={slotWhere(slots, live, t)} anchor={compact ? null : shown.anchor} me={p.me} now={now} onClose={() => setShown(null)}
        onRun={() => { setShown(null); p.onOpen(live); }}
        onConversation={live.agentId && p.openAgent ? () => { setShown(null); p.openAgent!(live.agentId!); } : undefined} /> : null}
    </View>
  );
}

function Muted({ text }: { text: string }) {
  const { c } = useUi();
  return <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{text}</Text>;
}

function StaleLine() {
  const { c } = useUi();
  const t = useT();
  return <Text style={{ fontSize: type.meta.fontSize, color: c.statusWarning }}>{t("runs.stale")}</Text>;
}

function AttentionText({ r, now }: { r: RunRow; now: number }) {
  const { c } = useUi();
  const t = useT();
  const uws = r.userWaitSuspended;
  const uwsNote = uws
    ? (uws.pendingResume ? t("runs.suspended.answeredQueued") : t("runs.suspended.slotReleased", { wait: formatNonBlockingWait(uws.thresholdMinutes) }))
    : null;
  return (
    <View style={{ flex: 1, minWidth: 0, gap: space[1] }}>
      <Text numberOfLines={1} style={{ fontSize: type.title.fontSize, fontWeight: "600", color: c.foreground }}>{r.title ?? runName(r)}</Text>
      <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{[r.title ? runName(r) : null, r.role, uwsNote, runAge(r, now, t)].filter(Boolean).join(" · ")}</Text>
    </View>
  );
}

// Runs temporarily suspended while waiting on user judgment (slot released) or answered and queued to resume.
function SuspendedRuns({ runs, now, onOpen }: { runs: RunRow[]; now: number; onOpen(r: RunRow): void }) {
  const { c } = useUi();
  const t = useT();
  return (
    <View style={{ gap: space[2] }}>
      <Text accessibilityRole="header" style={{ fontSize: type.title.fontSize, fontWeight: "600", color: c.foreground }}>{t("runs.suspended.header", { count: runs.length })}</Text>
      <Group>
        {runs.map((r, i) => {
          const uws = r.userWaitSuspended!;
          const reason = uws.pendingResume
            ? t("runs.suspended.answeredResumeWhenSlot")
            : t("runs.suspended.waitingDetail", { reason: uws.reason, wait: formatNonBlockingWait(uws.thresholdMinutes), ago: ago(uws.since, now, t) });
          return (
            <Row key={r.run} first={i === 0} onPress={() => onOpen(r)} label={t("runs.suspended.openA11y", { run: runWords(r), state: runPill(r.state, r, t).word })}>
              <View style={{ flexDirection: "row", gap: space[3], alignItems: "center" }}>
                <RunAvatar r={r} />
                <View style={{ flex: 1, minWidth: 0, gap: space[1] }}>
                  <Text numberOfLines={1} style={{ fontSize: type.title.fontSize, fontWeight: "600", color: c.foreground }}>{r.title ?? runName(r)}</Text>
                  <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{[r.title ? runName(r) : null, r.role, reason].filter(Boolean).join(" · ")}</Text>
                </View>
                <StatePill state={r.state} run={r} />
              </View>
            </Row>
          );
        })}
      </Group>
    </View>
  );
}

// One role: its header, then one cell for each allowed slot; the runs past `max` come after a divider.
function RoleGroup({ s, override, selected, filter, onChange, onOpen }: {
  s: RoleSlots; override: string | null; selected: string | null; filter: RunFilter; onChange(): void;
  onOpen(r: RunRow, anchor: Shown["anchor"]): void;
}) {
  const { c, reduceMotion } = useUi();
  const t = useT();
  // A run the feed adds glides into its cell and one it drops leaves on the exit curve; the first data and a filter switch animate nothing.
  const { shown, gone, settled } = usePresence(s.filled, (r) => r.run, false, filter);
  const active = useAnimatedNumber(s.filled.length, reduceMotion);
  const attention = s.filled.filter(needsAttention).length;
  const label = [
    t("runs.role.slotsBusy", { role: s.role, filled: s.filled.length, max: s.max }),
    s.over ? t("runs.role.overCapacityCount", { count: s.over }) : null,
    attention ? t("runs.role.needsAttentionCount", { count: attention }) : null,
    override || null,
  ].filter(Boolean).join(", ");
  // A leaving run keeps its cell until its exit ends, but takes no slot number: the cells count only the runs that stay.
  const cells = [];
  const plan = cellPlan(shown.map((e) => e.leaving), s.max);
  for (const [i, e] of shown.entries()) {
    const { over, divider } = plan[i];
    if (divider) cells.push(<View key="divider" style={{ width: 1, height: CELL, backgroundColor: c.border }} />);
    cells.push(<Cell key={e.key} r={e.item} over={over} leaving={e.leaving} fresh={e.fresh} selected={selected === e.key} onGone={() => gone(e.key)} onSettled={() => settled(e.key)}
      onOpen={(a) => onOpen(e.item, a)} />);
  }
  for (let i = shown.length; i < s.max; i++) cells.push(<FreeCell key={`free-${i}`} />);
  return (
    <Group>
      <View style={{ paddingHorizontal: space[4], paddingTop: space[3], paddingBottom: space[2], gap: space[3] }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], flexWrap: "wrap" }}>
          {/* Only the header text is one accessible element: the cells and Change stay reachable. */}
          <View accessible accessibilityLabel={label} style={{ flexDirection: "row", alignItems: "center", gap: space[2], flexWrap: "wrap", flexShrink: 1 }}>
            <Text style={{ fontSize: type.title.fontSize, fontWeight: "600", color: c.foreground }}>{s.role}</Text>
            <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>
              <Text style={{ fontWeight: "600", color: c.foreground }}>{active}</Text>{t("runs.role.ofMax", { max: s.max })}
            </Text>
            {s.over ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.statusDanger, borderWidth: 1, borderColor: c.statusDanger, borderRadius: radius.control, paddingHorizontal: space[2] }}>{t("runs.role.overCapacity")}</Text> : null}
            {override ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.statusWarning, borderWidth: 1, borderColor: c.statusWarning, borderRadius: radius.control, paddingHorizontal: space[2] }}>{override}</Text> : null}
          </View>
          <View style={{ flex: 1 }} />
          <Btn kind="quiet" label={t("common.change")} a11y={t("runs.role.changeA11y", { role: s.role })} onPress={onChange} />
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>{cells}</View>
      </View>
    </Group>
  );
}

function FreeCell() {
  const { c } = useUi();
  return <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: CELL, height: CELL, borderRadius: radius.card, borderWidth: 1, borderStyle: "dashed", borderColor: c.border }} />;
}

// A filled cell: the run's avatar and its identifier. The card anchors to it.
function Cell(p: { r: RunRow; over: boolean; leaving: boolean; fresh: boolean; selected: boolean; onGone(): void; onSettled(): void; onOpen(a: Shown["anchor"]): void }) {
  const { c } = useUi();
  const t = useT();
  const box = useRef<View>(null);
  const r = p.r;
  const attention = needsAttention(r);
  const border = p.over ? c.statusDanger : attention ? c.statusWarning : c.border;
  return (
    <RunPresence leaving={p.leaving} fresh={p.fresh} onGone={p.onGone} onSettled={p.onSettled}>
      <View ref={box} collapsable={false} style={{ alignItems: "center", gap: space[1], width: CELL + space[3] }}>
        <Press accessibilityRole="button" accessibilityLabel={t("runs.cell.a11y", { run: runWords(r), state: runPill(r.state, r, t).word })} aria-expanded={p.selected} disabled={p.leaving}
          onPress={() => (box.current ? box.current.measureInWindow((x, y, width, height) => p.onOpen({ x, y, width, height })) : p.onOpen(null))}
          style={{ width: CELL, height: CELL, borderRadius: radius.card, alignItems: "center", justifyContent: "center", backgroundColor: c.surface0,
            borderWidth: p.selected ? 2 : 1, borderStyle: attention ? "dashed" : "solid", borderColor: p.selected ? c.foreground : border }}>
          <RunAvatar r={r} />
        </Press>
        <Text numberOfLines={1} style={{ fontSize: type.caption.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{runCaption(r)}</Text>
      </View>
    </RunPresence>
  );
}

// The runs that ended in the window and hold no slot: muted cells that open the same card.
function Ended({ runs, selected, onOpen }: { runs: RunRow[]; selected: string | null; onOpen(r: RunRow, a: Shown["anchor"]): void }) {
  const { c } = useUi();
  const t = useT();
  if (!runs.length) return null;
  return (
    <View style={{ gap: space[2] }}>
      <Text accessibilityRole="header" style={{ fontSize: type.title.fontSize, fontWeight: "600", color: c.foreground }}>{t("runs.ended.header")}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
        {runs.map((r) => <EndedCell key={r.run} r={r} selected={selected === r.run} onOpen={(a) => onOpen(r, a)} />)}
      </View>
    </View>
  );
}

function EndedCell({ r, selected, onOpen }: { r: RunRow; selected: boolean; onOpen(a: Shown["anchor"]): void }) {
  const { c } = useUi();
  const t = useT();
  const box = useRef<View>(null);
  return (
    <View ref={box} collapsable={false} style={{ alignItems: "center", gap: space[1], width: CELL + space[3], opacity: 0.7 }}>
      <Press accessibilityRole="button" accessibilityLabel={t("runs.ended.a11y", { run: runWords(r), state: runPill(r.state, r, t).word })} aria-expanded={selected}
        onPress={() => (box.current ? box.current.measureInWindow((x, y, width, height) => onOpen({ x, y, width, height })) : onOpen(null))}
        style={{ width: CELL, height: CELL, borderRadius: radius.card, alignItems: "center", justifyContent: "center", backgroundColor: c.surface1, borderWidth: selected ? 2 : 1, borderColor: selected ? c.foreground : c.border }}>
        <RunAvatar r={r} />
      </Press>
      <Text numberOfLines={1} style={{ fontSize: type.caption.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{runCaption(r)}</Text>
    </View>
  );
}

// The card of one run: under its cell on wide (a menu that closes on an outside press or Escape), a sheet on compact.
function Card(p: { run: RunRow; where: string; anchor: Shown["anchor"]; me: string | null; now: number; onClose(): void; onRun(): void; onConversation?: () => void }) {
  const { c, compact } = useUi();
  const t = useT();
  const r = p.run;
  const name = t("runs.card.title", { name: runName(r) });
  const menuLabel = `${name}: ${r.title ?? runPill(r.state, r, t).word}`;
  const body = (
    <View style={{ gap: space[3] }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <RunAvatar r={r} />
        <Text style={{ flex: 1, fontSize: type.body.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{runName(r)}</Text>
        <StatePill state={r.state} run={r} />
      </View>
      {r.title ? <Text numberOfLines={compact ? undefined : 2} style={{ fontSize: compact ? type.heading.fontSize : type.title.fontSize, fontWeight: "600", color: c.foreground }}>{r.title}</Text> : null}
      <View style={{ gap: space[1] }}>
        <Fact k={t("common.role")} v={p.where} />
        <Fact k={t("common.agent")} v={[r.provider, r.model].filter(Boolean).join(" · ") || t("common.unknown")} />
        <Fact k={t("runs.card.started")} v={t("runs.card.startedValue", { age: runAge(r, p.now, t), who: startedByText(r, p.me, t) })} />
      </View>
    </View>
  );
  const buttons = (
    <>
      <Btn kind="secondary" label={t("runs.card.openRun")} a11y={t("runs.card.openRunA11y", { name: runName(r) })} full={compact} onPress={p.onRun} />
      {p.onConversation ? <Btn kind="secondary" label={t("runs.card.openConversation")} a11y={t("runs.card.openConversationA11y")} full={compact} onPress={p.onConversation} /> : null}
    </>
  );
  if (compact) {
    return <Sheet title={name} open onOpenChange={(o) => { if (!o) p.onClose(); }} footer={buttons}>{body}</Sheet>;
  }
  return (
    <AnchoredMenu anchor={p.anchor} onClose={p.onClose} label={menuLabel}>
      <View style={{ gap: space[3], padding: space[3] }}>
        {body}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>{buttons}</View>
      </View>
    </AnchoredMenu>
  );
}

function Fact({ k, v }: { k: string; v: string }) {
  const { c } = useUi();
  return (
    <View style={{ flexDirection: "row", gap: space[3] }}>
      <Text style={{ width: 64, fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{k}</Text>
      <Text style={{ flex: 1, fontSize: type.meta.fontSize, color: c.foreground }}>{v}</Text>
    </View>
  );
}
