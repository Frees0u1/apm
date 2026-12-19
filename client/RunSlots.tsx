// The Runs panel (docs/design.md 9.3.1): one group per capacity role, one cell per allowed slot. A run that holds a slot fills a cell;
// a press on a filled cell opens a card (a menu under the cell on wide, a sheet on compact) with the run's facts and two buttons.
import { useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { capacityOverride, filterRuns, needsAttention, refText, RUN_FILTERS, runPill, runSlots, startedByText, type EngineStatus, type RoleSlots, type RunFilter, type RunRow } from "../shared/contracts";
import { Group, RunAvatar, RunPresence, Row, StatePill, Title, runAge } from "./Apm";
import { AnchoredMenu, Btn, Press, Segmented, Sheet, Skeleton, TABULAR, useUi } from "./kit";
import { useAnimatedNumber, usePresence } from "./motion";
import { RunsMore } from "./RunsMore";
import { radius, space, type } from "./tokens";
import { useNow } from "./useNow";

const CELL = 44;
const runName = (r: RunRow) => (r.ref?.pr || r.ref?.issue ? refText(r.ref, r.role) : r.role);
const runWords = (r: RunRow) => (r.title ? `${runName(r)}, ${r.title}` : runName(r));
const nothing = (filter: RunFilter) => (filter === "attention" ? "No run needs attention." : "Nothing is running. Every slot is free.");

type More = { count: number; loading: boolean; error: string | null; onPress(): void };
type Props = {
  data: RunRow[] | null; status: EngineStatus | null; me: string | null; more: More;
  onOpen(r: RunRow): void; openAgent?: (agentId: string) => void; onSettings(): void;
};
type Shown = { run: RunRow; anchor: { x: number; y: number; width: number; height: number } | null };
// The states of a run that is over: it holds no slot and nothing more will happen to it.
const FINISHED = ["ended", "reported", "published", "recorded", "failed", "lost", "no_report", "cancelled"];
// The cell caption: the issue for an implementer and the PR for the other roles (as `refText` does), else the role.
const caption = (r: RunRow) => {
  const n = r.role === "implementer" ? r.ref?.issue ?? r.ref?.pr : r.ref?.pr ?? r.ref?.issue;
  return n ? `#${n}` : r.role;
};
// The Role row of the card, from the run's newest row: its slot, or why it holds none.
function whereText(slots: RoleSlots[], r: RunRow): string {
  const s = slots.find((x) => x.role === r.role);
  const i = s ? s.filled.findIndex((f) => f.run === r.run) : -1;
  if (s && i >= 0) return `${s.role}, slot ${i + 1} of ${s.max}`;
  return FINISHED.includes(r.state) ? "ended, holds no slot" : `${r.role}, holds no slot`;
}

export function RunSlotsPanel(p: Props) {
  const { compact } = useUi();
  const [filter, setFilter] = useState<RunFilter>("active");
  const [shown, setShown] = useState<Shown | null>(null);
  const now = useNow(1000);
  const slots = useMemo(() => (p.data && p.status?.panel ? runSlots(p.status.panel.capacity, p.data) : null), [p.data, p.status?.panel]);
  // The card follows its run's newest row, and shows no more when the feed no longer lists the run.
  const live = shown ? p.data?.find((r) => r.run === shown.run.run) ?? null : null;
  if (!p.data || !slots || !p.status?.panel) return <View style={{ gap: space[2] }}><Title text="Runs" /><Skeleton h={132} r={radius.panel} /></View>;
  const holding = new Set(slots.flatMap((s) => s.filled.map((r) => r.run)));
  const attention = filterRuns(p.data, "attention");
  // Active counts what Active shows: the runs that fill a cell.
  const label = (f: RunFilter) => (f === "active" ? `Active ${holding.size}` : f === "attention" ? `${compact ? "Attention" : "Needs attention"} ${attention.length}` : compact ? "All" : "All · 24 h");
  const pills = (
    <View style={{ width: compact ? undefined : 400 }}>
      <Segmented<RunFilter> a11y="Show runs" value={filter} onChange={setFilter} options={RUN_FILTERS.map((f): { value: RunFilter; label: string } => ({ value: f, label: label(f) }))} />
    </View>
  );
  const ended = filter === "all" ? p.data.filter((r) => !holding.has(r.run) && FINISHED.includes(r.state)) : [];
  const open = (run: RunRow, anchor: Shown["anchor"]) => setShown((s) => (s && s.run.run === run.run && !compact ? null : { run, anchor }));
  const empty = filter === "attention" ? attention.length === 0 : holding.size === 0;
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Runs" count={holding.size} right={compact ? null : pills} />
      {compact ? pills : null}
      {slots.map((s) => (
        <RoleGroup key={s.role} s={s} override={capacityOverride(s.role, p.status!.overrides, now)} selected={shown?.run.run ?? null} filter={filter}
          onChange={p.onSettings} onOpen={open} />
      ))}
      {empty ? <Muted text={nothing(filter)} /> : null}
      {filter === "attention" && !empty ? (
        <Group>
          {attention.map((r, i) => (
            <Row key={r.run} first={i === 0} onPress={() => p.onOpen(r)} label={`${runWords(r)}, ${runPill(r.state, r).word}. Open details`}>
              <View style={{ flexDirection: "row", gap: space[3], alignItems: "center" }}>
                <RunAvatar r={r} />
                <AttentionText r={r} now={now} />
                <StatePill state={r.state} run={r} />
              </View>
            </Row>
          ))}
        </Group>
      ) : null}
      {filter === "all" ? (
        <View style={{ gap: space[2] }}>
          <Ended runs={ended} selected={shown?.run.run ?? null} onOpen={open} />
          <RunsMore {...p.more} />
        </View>
      ) : null}
      {p.status.panel.stale ? <StaleLine since={p.status.panel.stale} /> : null}
      {shown && live ? <Card run={live} where={whereText(slots, live)}anchor={compact ? null : shown.anchor} me={p.me} now={now} onClose={() => setShown(null)}
        onRun={() => { setShown(null); p.onOpen(live); }}
        onConversation={live.agentId && p.openAgent ? () => { setShown(null); p.openAgent!(live.agentId!); } : undefined} /> : null}
    </View>
  );
}

function Muted({ text }: { text: string }) {
  const { c } = useUi();
  return <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{text}</Text>;
}

function StaleLine({ since }: { since: unknown }) {
  const { c } = useUi();
  return <Text style={{ fontSize: type.meta.fontSize, color: c.statusWarning }}>{`The last read failed${typeof since === "string" ? ` (since ${since})` : ""}. This shows the last data.`}</Text>;
}

function AttentionText({ r, now }: { r: RunRow; now: number }) {
  const { c } = useUi();
  return (
    <View style={{ flex: 1, minWidth: 0, gap: space[1] }}>
      <Text numberOfLines={1} style={{ fontSize: type.title.fontSize, fontWeight: "600", color: c.foreground }}>{r.title ?? runName(r)}</Text>
      <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{[r.title ? runName(r) : null, r.role, runAge(r, now)].filter(Boolean).join(" · ")}</Text>
    </View>
  );
}

// One role: its header, then one cell for each allowed slot; the runs past `max` come after a divider.
function RoleGroup({ s, override, selected, filter, onChange, onOpen }: {
  s: RoleSlots; override: string | null; selected: string | null; filter: RunFilter; onChange(): void;
  onOpen(r: RunRow, anchor: Shown["anchor"]): void;
}) {
  const { c, reduceMotion } = useUi();
  // A run the feed adds glides into its cell and one it drops leaves on the exit curve; the first data and a filter switch animate nothing.
  const { shown, gone, settled } = usePresence(s.filled, (r) => r.run, false, filter);
  const active = useAnimatedNumber(s.filled.length, reduceMotion);
  const attention = s.filled.filter(needsAttention).length;
  const label = `${s.role}: ${s.filled.length} of ${s.max} slots busy${s.over ? `, ${s.over} over capacity` : ""}${attention ? `, ${attention} needs attention` : ""}${override ? `, ${override}` : ""}`;
  // A leaving run keeps its cell until its exit ends, but takes no slot number: the cells count only the runs that stay.
  const cells = [];
  let kept = 0;
  for (const e of shown) {
    const over = !e.leaving && kept >= s.max;
    if (over && kept === s.max) cells.push(<View key="divider" style={{ width: 1, height: CELL, backgroundColor: c.border }} />);
    if (!e.leaving) kept++;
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
              <Text style={{ fontWeight: "600", color: c.foreground }}>{active}</Text>{` of ${s.max}`}
            </Text>
            {s.over ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.statusDanger, borderWidth: 1, borderColor: c.statusDanger, borderRadius: radius.control, paddingHorizontal: space[2] }}>over capacity</Text> : null}
            {override ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.statusWarning, borderWidth: 1, borderColor: c.statusWarning, borderRadius: radius.control, paddingHorizontal: space[2] }}>{override}</Text> : null}
          </View>
          <View style={{ flex: 1 }} />
          <Btn kind="quiet" label="Change" a11y={`Change ${s.role} capacity`} onPress={onChange} />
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
  const box = useRef<View>(null);
  const r = p.r;
  const attention = needsAttention(r);
  const border = p.over ? c.statusDanger : attention ? c.statusWarning : c.border;
  return (
    <RunPresence leaving={p.leaving} fresh={p.fresh} onGone={p.onGone} onSettled={p.onSettled}>
      <View ref={box} collapsable={false} style={{ alignItems: "center", gap: space[1], width: CELL + space[3] }}>
        <Press accessibilityRole="button" accessibilityLabel={`Run ${runWords(r)}, ${runPill(r.state, r).word}`} aria-expanded={p.selected} disabled={p.leaving}
          onPress={() => (box.current ? box.current.measureInWindow((x, y, width, height) => p.onOpen({ x, y, width, height })) : p.onOpen(null))}
          style={{ width: CELL, height: CELL, borderRadius: radius.card, alignItems: "center", justifyContent: "center", backgroundColor: c.surface0,
            borderWidth: p.selected ? 2 : 1, borderStyle: attention ? "dashed" : "solid", borderColor: p.selected ? c.foreground : border }}>
          <RunAvatar r={r} />
        </Press>
        <Text numberOfLines={1} style={{ fontSize: type.caption.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{caption(r)}</Text>
      </View>
    </RunPresence>
  );
}

// The runs that ended in the window and hold no slot: muted cells that open the same card.
function Ended({ runs, selected, onOpen }: { runs: RunRow[]; selected: string | null; onOpen(r: RunRow, a: Shown["anchor"]): void }) {
  const { c } = useUi();
  if (!runs.length) return null;
  return (
    <View style={{ gap: space[2] }}>
      <Text accessibilityRole="header" style={{ fontSize: type.title.fontSize, fontWeight: "600", color: c.foreground }}>Ended in the last 24 h</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
        {runs.map((r) => <EndedCell key={r.run} r={r} selected={selected === r.run} onOpen={(a) => onOpen(r, a)} />)}
      </View>
    </View>
  );
}

function EndedCell({ r, selected, onOpen }: { r: RunRow; selected: boolean; onOpen(a: Shown["anchor"]): void }) {
  const { c } = useUi();
  const box = useRef<View>(null);
  return (
    <View ref={box} collapsable={false} style={{ alignItems: "center", gap: space[1], width: CELL + space[3], opacity: 0.7 }}>
      <Press accessibilityRole="button" accessibilityLabel={`Ended run ${runWords(r)}, ${runPill(r.state, r).word}`} aria-expanded={selected}
        onPress={() => (box.current ? box.current.measureInWindow((x, y, width, height) => onOpen({ x, y, width, height })) : onOpen(null))}
        style={{ width: CELL, height: CELL, borderRadius: radius.card, alignItems: "center", justifyContent: "center", backgroundColor: c.surface1, borderWidth: selected ? 2 : 1, borderColor: selected ? c.foreground : c.border }}>
        <RunAvatar r={r} />
      </Press>
      <Text numberOfLines={1} style={{ fontSize: type.caption.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{caption(r)}</Text>
    </View>
  );
}

// The card of one run: under its cell on wide (a menu that closes on an outside press or Escape), a sheet on compact.
function Card(p: { run: RunRow; where: string; anchor: Shown["anchor"]; me: string | null; now: number; onClose(): void; onRun(): void; onConversation?: () => void }) {
  const { c, compact } = useUi();
  const r = p.run;
  const name = `Run ${runName(r)}: ${r.title ?? runPill(r.state, r).word}`;
  const body = (
    <View style={{ gap: space[3] }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <RunAvatar r={r} />
        <Text style={{ flex: 1, fontSize: type.body.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{runName(r)}</Text>
        <StatePill state={r.state} run={r} />
      </View>
      {r.title ? <Text numberOfLines={compact ? undefined : 2} style={{ fontSize: compact ? type.heading.fontSize : type.title.fontSize, fontWeight: "600", color: c.foreground }}>{r.title}</Text> : null}
      <View style={{ gap: space[1] }}>
        <Fact k="Role" v={p.where} />
        <Fact k="Agent" v={[r.provider, r.model].filter(Boolean).join(" · ") || "unknown"} />
        <Fact k="Started" v={`${runAge(r, p.now)} ago by ${startedByText(r, p.me)}`} />
      </View>
    </View>
  );
  const buttons = (
    <>
      <Btn kind="secondary" label="Open run" a11y={`Open run details for ${runName(r)}`} full={compact} onPress={p.onRun} />
      {p.onConversation ? <Btn kind="secondary" label="Open conversation" a11y="Open the agent's conversation" full={compact} onPress={p.onConversation} /> : null}
    </>
  );
  if (compact) {
    return <Sheet title={name} open onOpenChange={(o) => { if (!o) p.onClose(); }} footer={buttons}>{body}</Sheet>;
  }
  return (
    <AnchoredMenu anchor={p.anchor} onClose={p.onClose} label={name}>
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
