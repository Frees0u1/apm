// The Agents tab (docs/design.md section 10): roles down the side, the work along the top (an issue, then its PRs),
// the agent where a role and an item cross, and the engine per role. Live and replay are one view: the bar at the
// bottom scrubs the engine's history and its right end is now. Display only: it takes the matrix as props.
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Animated, Text, View } from "react-native";
import { agentWho, ROLE_ICON, ROLE_LABEL, stateWord, type AgentRole, type CardAgent } from "../shared/agents";
import { AgentAvatar, AgentProfile, AgentsSheet } from "./Agents";
import {
  cellShown, eventAt, matrixRows, orderGroups, splitQuiet, trackStops,
  type EngineHead, type EngineRow, type MatrixCell, type MatrixData, type MatrixGroup, type ReplayEvent, type Tone,
} from "./agents-matrix";
import { Banner, Btn, Empty, IconButton, Press, Skeleton, TABULAR, useUi, type C } from "./kit";
import { useEnter, useMeter } from "./motion";
import { radius, space, type } from "./tokens";

export type ReplayProps = {
  range: string; events: ReplayEvent[]; now: number; at: number; playing: boolean; speed: number;
  onScrub(at: number): void; onPlay(): void; onSpeed(): void; onNext(): void; onNow(): void; onRange(): void;
};

const toneColor = (c: C, t: Tone) => (t === "ok" ? c.statusSuccess : t === "warn" ? c.statusWarning : t === "danger" ? c.statusDanger : c.foregroundMuted);
// Sizes: a phone shows about four items beside the role column; wide adds the engine column on the right.
const dims = (compact: boolean) => (compact ? { col: 76, row: 64, role: 144, engine: 0, avatar: 28 } : { col: 92, row: 60, role: 148, engine: 216, avatar: 24 });
const BAND = 22;
const HEAD = 40;
const SUB = 24;

export function AgentsMatrix(p: { data: MatrixData | null; loading: boolean; error: string | null; onRetry(): void; fresh: ReadonlySet<string>; replay: ReplayProps }) {
  const { c, compact } = useUi();
  const live = p.replay.at >= p.replay.now;
  const groups = p.data ? orderGroups(p.data.groups) : [];
  // A grid only when some agent is on it: items alone, all quiet, read as the empty state.
  const staffed = !!p.data && (splitQuiet(groups, p.data.cells).busy.length > 0 || matrixRows(p.data.engine.rows).includes("setup"));
  const grid = !p.loading && staffed;
  const atEvent = p.replay.events[eventAt(p.replay.events, p.replay.at)];
  return (
    <View style={{ flex: 1, backgroundColor: c.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], paddingHorizontal: space[4], paddingTop: space[3], paddingBottom: space[2], minHeight: 48 }}>
        <Text accessibilityRole="header" style={{ fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground }}>Agents</Text>
        {grid ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{groups.length} items</Text> : null}
        <View style={{ flex: 1 }} />
        {live ? <ModeTag dot={c.statusSuccess} label="Live" />
          : <ModeTag dot={c.statusWarning} label={`Replay · ${atEvent?.clock ?? "start"}`} onNow={p.replay.onNow} />}
      </View>
      {p.data && (compact || !grid) ? <EngineStrip head={p.data.engine.head} rows={compact ? [] : p.data.engine.rows} /> : null}
      {p.error ? <View style={{ paddingHorizontal: space[4], paddingBottom: space[2] }}><Banner text="Couldn't read the engine's records" detail={p.error} onRetry={p.onRetry} /></View> : null}
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: space[4] }}>
        {p.loading ? <SkeletonGrid />
          : grid ? <Grid data={p.data!} groups={groups} fresh={p.fresh} />
          : p.error ? null
          : <Empty title={live ? "No agents at work" : "No agents at this time"} icon="Bot" />}
      </ScrollView>
      <ReplayBar {...p.replay} />
    </View>
  );
}

// Live, or the replayed time; in replay it is also the way back to now (the phone has no Now button).
function ModeTag({ dot, label, onNow }: { dot: string; label: string; onNow?(): void }) {
  const { c, touch } = useUi();
  const body = (
    <>
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: dot }} />
      <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{label}</Text>
      {onNow ? <Icon name="X" size={12} color={c.foregroundMuted} /> : null}
    </>
  );
  const look = { height: touch ? 32 : 24, flexDirection: "row" as const, alignItems: "center" as const, gap: 6, paddingHorizontal: space[2], borderRadius: radius.pill, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 };
  if (!onNow) return <View style={look}>{body}</View>;
  return <Press accessibilityRole="button" accessibilityLabel={`${label}. Back to now`} onPress={onNow} hitSlop={6} style={look}>{body}</Press>;
}

// The engine's own state: a strip under the title on a phone (and on wide when there is no grid to head).
function EngineStrip({ head, rows }: { head: EngineHead; rows: EngineRow[] }) {
  const { c } = useUi();
  return (
    <View style={{ marginHorizontal: space[4], marginBottom: space[2], paddingVertical: space[2], paddingHorizontal: space[3], borderRadius: radius.card, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, gap: 2 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="Cog" size={14} color={c.foregroundMuted} />
        <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>Engine</Text>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: toneColor(c, head.tone) }} />
        <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: toneColor(c, head.tone) }}>{head.word}</Text>
      </View>
      <Text numberOfLines={2} style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted, fontVariant: TABULAR }}>
        {[...head.facts, ...rows.map((r) => `${ROLE_LABEL[r.role]} ${r.word.toLowerCase()}`)].join(" · ")}
      </Text>
    </View>
  );
}

/* ---------- The grid ---------- */

type Open = { kind: "profile"; agent: CardAgent; ref: string } | { kind: "list"; agents: CardAgent[]; ref: string; role: AgentRole } | null;

function Grid({ data, groups, fresh }: { data: MatrixData; groups: MatrixGroup[]; fresh: ReadonlySet<string> }) {
  const { c, compact } = useUi();
  const d = dims(compact);
  const rows = matrixRows(data.engine.rows);
  const { busy, quiet } = splitQuiet(groups, data.cells);
  const [showQuiet, setShowQuiet] = useState(false);
  const shown = showQuiet ? [...busy, ...quiet] : busy;
  const banded = shown.some((g) => g.parent);
  const headH = (banded ? BAND : 0) + HEAD + SUB;
  const cells = new Map(data.cells.map((x) => [`${x.role}/${x.column}`, x]));
  const engine = new Map(data.engine.rows.map((r) => [r.role, r]));
  const [open, setOpen] = useState<Open>(null);
  const openRepo = (a: CardAgent) => setOpen({ kind: "profile", agent: a, ref: "the repository" });
  return (
    <View style={{ flexDirection: "row", marginHorizontal: compact ? 0 : space[4], borderTopWidth: 1, borderBottomWidth: 1, borderColor: c.border, ...(compact ? {} : { borderWidth: 1, borderRadius: radius.panel, overflow: "hidden" as const }) }}>
      <View style={{ width: d.role, backgroundColor: c.surface1, borderRightWidth: 1, borderColor: c.border }}>
        <View style={{ height: headH, justifyContent: "flex-end", paddingHorizontal: space[3], paddingBottom: 6 }}>
          <Text style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: c.foregroundMuted }}>Role</Text>
        </View>
        {rows.map((r) => <RoleCell key={r} role={r} engine={compact ? engine.get(r) ?? null : null} height={d.row} onOpen={openRepo} />)}
      </View>
      <ScrollView horizontal style={{ flex: 1, minWidth: 0 }} showsHorizontalScrollIndicator={false}>
        <View style={{ flexDirection: "row" }}>
          {shown.map((g, gi) => {
            const prev = shown[gi - 1];
            const firstOfParent = !!g.parent && prev?.parent?.number !== g.parent.number;
            return (
              <View key={g.issue} style={{ width: g.columns.length * d.col + (gi ? 1 : 0), borderLeftWidth: gi ? 1 : 0, borderColor: c.border }}>
                {banded ? <ParentBand group={g} first={firstOfParent} /> : null}
                <GroupHead group={g} />
                <View style={{ flexDirection: "row", height: SUB }}>
                  {g.columns.map((col) => (
                    <View key={col.key} style={{ width: d.col, alignItems: "center", justifyContent: "center", borderTopWidth: 1, borderColor: c.border }}>
                      <Text style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: c.foregroundMuted, fontVariant: TABULAR }}>
                        {col.kind === "issue" ? "Issue" : `PR ${col.number}`}
                      </Text>
                    </View>
                  ))}
                </View>
                {rows.map((r) => (
                  <View key={r} style={{ flexDirection: "row", height: d.row, borderTopWidth: 1, borderColor: c.border }}>
                    {g.columns.map((col) => {
                      const cell = cells.get(`${r}/${col.key}`);
                      const ref = `#${col.number}`;
                      return <Cell key={col.key} cell={cell ?? null} width={d.col} size={d.avatar} fresh={fresh} refText={ref}
                        onOpen={(list) => setOpen(list.length === 1 ? { kind: "profile", agent: list[0], ref } : { kind: "list", agents: list, ref, role: r })} />;
                    })}
                  </View>
                ))}
              </View>
            );
          })}
          {quiet.length ? (
            <Press accessibilityRole="button" accessibilityLabel={showQuiet ? "Fold the items without agents" : `Show ${quiet.length} items without agents`} onPress={() => setShowQuiet(!showQuiet)}
              style={{ width: d.col, height: headH + rows.length * (d.row + 1), borderLeftWidth: shown.length ? 1 : 0, borderColor: c.border, alignItems: "center", justifyContent: "center", gap: 4 }}>
              <Icon name={showQuiet ? "ChevronsLeft" : "ChevronsRight"} size={16} color={c.foregroundMuted} />
              <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{showQuiet ? "Fold" : `+${quiet.length}`}</Text>
              <Text style={{ fontSize: type.caption.fontSize, color: c.foregroundMuted }}>no agent</Text>
            </Press>
          ) : null}
        </View>
      </ScrollView>
      {d.engine ? (
        <View style={{ width: d.engine, zIndex: 1, backgroundColor: c.surface1, borderLeftWidth: 1, borderColor: c.border }}>
          <EngineHeadCell head={data.engine.head} height={headH} />
          {rows.map((r) => <EngineCell key={r} row={engine.get(r) ?? null} height={d.row} onOpen={openRepo} />)}
        </View>
      ) : null}
      {open?.kind === "profile" ? <AgentProfile agent={open.agent} refText={open.ref} onOpen={null} onClose={() => setOpen(null)} /> : null}
      {open?.kind === "list" ? (
        <AgentsSheet title={`${ROLE_LABEL[open.role]}s on ${open.ref}`} list={open.agents} refText={open.ref} open onClose={() => setOpen(null)}
          onProfile={(a) => setOpen({ kind: "profile", agent: a, ref: open.ref })} />
      ) : null}
    </View>
  );
}

function RoleCell({ role, engine, height, onOpen }: { role: AgentRole; engine: EngineRow | null; height: number; onOpen(a: CardAgent): void }) {
  const { c } = useUi();
  return (
    <View style={{ height, borderTopWidth: 1, borderColor: c.border, paddingHorizontal: engine ? 10 : space[3], flexDirection: "row", alignItems: "center", gap: engine ? 6 : space[2] }}>
      <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: c.surface2, alignItems: "center", justifyContent: "center" }}>
        <Icon name={ROLE_ICON[role]} size={12} color={c.foreground} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{ROLE_LABEL[role]}</Text>
        {/* On a phone the engine's word for the role sits under it (the slots do not fit; the APM tab's Capacity has them). */}
        {engine ? (
          <Text numberOfLines={1} style={{ fontSize: type.caption.fontSize, lineHeight: type.caption.lineHeight, fontWeight: "500", color: toneColor(c, engine.tone) }}>{engine.word}</Text>
        ) : null}
      </View>
      {engine?.agents?.length ? <RepoAgent agents={engine.agents} onOpen={onOpen} /> : null}
    </View>
  );
}

// A repository agent (setup) where its role row meets the engine: the first one, needs input first; it opens its profile.
function RepoAgent({ agents, onOpen }: { agents: CardAgent[]; onOpen(a: CardAgent): void }) {
  const { c } = useUi();
  const a = cellShown(agents).shown[0];
  return (
    <Press accessibilityRole="button" accessibilityLabel={`${agentWho(a, "the repository")}, ${stateWord(a)}. Open`} title={agentWho(a, "the repository")} onPress={() => onOpen(a)} hover={false} hitSlop={8}
      style={{ padding: 4 }}>
      <AgentAvatar agent={a} size={24} cut={c.surface1} />
    </Press>
  );
}

// The band over the children of a split issue: the first child names the parent, the others continue the band.
function ParentBand({ group, first }: { group: MatrixGroup; first: boolean }) {
  const { c } = useUi();
  return (
    <View style={{ height: BAND, justifyContent: "center", paddingHorizontal: space[2], backgroundColor: group.parent ? c.surface1 : "transparent", borderBottomWidth: group.parent ? 1 : 0, borderColor: c.border }}>
      {group.parent && first ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Icon name="GitFork" size={11} color={c.foregroundMuted} />
          <Text numberOfLines={1} style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: c.foregroundMuted }}>
            {`#${group.parent.number} split · ${group.parent.title}`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function GroupHead({ group }: { group: MatrixGroup }) {
  const { c } = useUi();
  return (
    <View style={{ height: HEAD, paddingHorizontal: space[2], justifyContent: "center" }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {group.attention ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.statusWarning }} /> : null}
        <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>#{group.issue}</Text>
      </View>
      <Text numberOfLines={1} style={{ fontSize: type.caption.fontSize, lineHeight: type.caption.lineHeight, color: c.foregroundMuted }}>{group.title}</Text>
    </View>
  );
}

// One crossing of a role and an item: its agents, needs input first, or nothing. A quota wait adds an hourglass.
function Cell(p: { cell: MatrixCell | null; width: number; size: number; refText: string; fresh: ReadonlySet<string>; onOpen(list: CardAgent[]): void }) {
  const { c } = useUi();
  const list = p.cell?.agents ?? [];
  if (!list.length) return <View style={{ width: p.width }} />;
  const { shown, more } = cellShown(list);
  const label = `${list.map((a) => `${agentWho(a, p.refText)}, ${stateWord(a)}`).join("; ")}${p.cell?.paused ? ", waiting for quota" : ""}. Open`;
  return (
    <Press accessibilityRole="button" accessibilityLabel={label} title={label} onPress={() => p.onOpen(list)} hover={false}
      style={{ width: p.width, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10 }}>
      {shown.map((a) => <Enter key={a.id} fresh={p.fresh.has(a.id)}><AgentAvatar agent={a} size={p.size} cut={c.surface0} /></Enter>)}
      {more ? (
        <View style={{ height: p.size, minWidth: p.size, paddingHorizontal: 6, borderRadius: p.size / 2, backgroundColor: c.surface2, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ fontSize: 12, fontWeight: "500", color: c.foreground, fontVariant: TABULAR }}>+{more}</Text>
        </View>
      ) : null}
      {p.cell?.paused ? (
        <View style={{ position: "absolute", top: 6, right: 6, width: 18, height: 18, borderRadius: 9, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.statusWarning, alignItems: "center", justifyContent: "center" }}>
          <Icon name="Hourglass" size={10} color={c.statusWarning} />
        </View>
      ) : null}
    </Press>
  );
}

// An avatar that just started rises in on `glide`; one that was there renders still.
function Enter({ fresh, children }: { fresh: boolean; children: ReactNode }) {
  const { reduceMotion } = useUi();
  const e = useEnter(true, { appear: fresh, reduceMotion });
  return <Animated.View style={e.style}>{children}</Animated.View>;
}

function EngineHeadCell({ head, height }: { head: EngineHead; height: number }) {
  const { c } = useUi();
  return (
    <View style={{ height, paddingHorizontal: space[3], paddingVertical: 6, justifyContent: "flex-end", gap: 2 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: c.foregroundMuted }}>Engine</Text>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: toneColor(c, head.tone) }} />
        <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: toneColor(c, head.tone) }}>{head.word}</Text>
      </View>
      <Text numberOfLines={2} style={{ fontSize: type.caption.fontSize, lineHeight: type.caption.lineHeight, color: c.foregroundMuted, fontVariant: TABULAR }}>{head.facts.join(" · ")}</Text>
    </View>
  );
}

function EngineCell({ row, height, onOpen }: { row: EngineRow | null; height: number; onOpen(a: CardAgent): void }) {
  const { c } = useUi();
  return (
    <View style={{ height, borderTopWidth: 1, borderColor: c.border, paddingHorizontal: space[3], flexDirection: "row", alignItems: "center", gap: space[2] }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        {row ? (
          <>
            <Text numberOfLines={1} style={{ fontSize: type.body.fontSize, fontWeight: "600", color: toneColor(c, row.tone) }}>{row.word}</Text>
            {row.slots ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{row.slots}</Text> : null}
          </>
        ) : <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>Idle</Text>}
      </View>
      {row?.agents?.length ? <RepoAgent agents={row.agents} onOpen={onOpen} /> : null}
    </View>
  );
}

function SkeletonGrid() {
  const { compact } = useUi();
  const d = dims(compact);
  return (
    <View aria-busy style={{ paddingHorizontal: space[4], gap: space[2] }}>
      {[0, 1, 2, 3, 4].map((i) => (
        <View key={i} style={{ flexDirection: "row", gap: space[2] }}>
          <View style={{ width: d.role - space[4] }}><Skeleton h={i ? d.row - 8 : 56} /></View>
          {Array.from({ length: compact ? 3 : 8 }, (_, k) => <View key={k} style={{ width: d.col - 8 }}><Skeleton h={i ? d.row - 8 : 56} /></View>)}
        </View>
      ))}
    </View>
  );
}

/* ---------- Replay ---------- */

// The scrubber under the matrix: play or pause, the track (one tick per event, a broken line over a long quiet gap,
// now at the right end), next event, speed and Now. The knob and the played part move by transform only.
function ReplayBar(p: ReplayProps) {
  const { c, compact, reduceMotion } = useUi();
  const [width, setWidth] = useState(0);
  const live = p.at >= p.now;
  const i = eventAt(p.events, p.at);
  const { x, broken } = trackStops(p.events, p.now, 30 * 60_000);
  const fraction = live ? 1 : i < 0 ? 0 : x[i];
  const k = useMeter(fraction, reduceMotion);
  const event = p.events[i];
  return (
    <View style={{ borderTopWidth: 1, borderColor: c.border, backgroundColor: c.surface1, paddingHorizontal: space[4], paddingTop: space[2], paddingBottom: compact ? space[4] : space[3], gap: space[2] }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Btn kind="secondary" label={p.range} iconRight="ChevronDown" a11y={`Range: ${p.range}`} onPress={p.onRange} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ textAlign: "right", fontSize: type.meta.fontSize, color: live ? c.foregroundMuted : c.foreground, fontVariant: TABULAR }}>
            {live ? "Now" : event ? `${event.clock} · ${event.what}` : "Start"}
          </Text>
        </View>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 2 : space[2] }}>
        <IconButton icon={p.playing ? "Pause" : "Play"} label={p.playing ? "Pause" : "Play"} onPress={p.onPlay} pressed={p.playing} />
        <View style={{ flex: 1, height: 32, justifyContent: "center", marginHorizontal: space[2] }} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
          accessibilityRole="adjustable" accessibilityLabel="History" aria-valuetext={live ? "Now" : event?.clock ?? "Start"}>
          {x.map((at, n) => {
            const to = n + 1 < x.length ? x[n + 1] : 1;
            return (
              <View key={n} style={{ position: "absolute", left: at * width, width: (to - at) * width, height: 0, borderTopWidth: 2, borderStyle: broken[n] ? "dashed" : "solid", borderColor: c.border }} />
            );
          })}
          <Animated.View pointerEvents="none" style={{ position: "absolute", left: 0, width: 1, height: 2, backgroundColor: c.foreground, transformOrigin: "0% 50%", transform: [{ scaleX: k.interpolate({ inputRange: [0, 1], outputRange: [0, Math.max(1, width)] }) }] }} />
          {p.events.map((e, n) => (
            <Press key={e.at} accessibilityRole="button" accessibilityLabel={`${e.clock} · ${e.what}`} title={`${e.clock} · ${e.what}`} hover={false} hitSlop={{ top: 12, bottom: 12, left: 4, right: 4 }}
              onPress={() => p.onScrub(e.at)} style={{ position: "absolute", left: x[n] * width - 4, width: 8, height: 16, alignItems: "center", justifyContent: "center" }}>
              <View style={{ width: 2, height: 10, borderRadius: 1, backgroundColor: n <= i || live ? c.foreground : c.foregroundMuted }} />
            </Press>
          ))}
          <View style={{ position: "absolute", right: -4, width: 8, height: 8, borderRadius: 4, backgroundColor: c.statusSuccess }} />
          <Animated.View pointerEvents="none" style={{ position: "absolute", left: -8, width: 16, height: 16, borderRadius: 8, borderWidth: 2, borderColor: c.surface1, backgroundColor: c.foreground,
            transform: [{ translateX: k.interpolate({ inputRange: [0, 1], outputRange: [0, Math.max(1, width)] }) }] }} />
        </View>
        <IconButton icon="SkipForward" label="Next event" onPress={p.onNext} />
        <Btn kind="quiet" label={`${p.speed}×`} a11y={`Speed ${p.speed} times`} onPress={p.onSpeed} />
        {compact ? null : <Btn kind="secondary" label="Now" icon="Radio" a11y="Back to now" disabled={live} onPress={p.onNow} />}
      </View>
    </View>
  );
}
