// The Agents tab as a production line (docs/design.md section 10), seen from above: six station rows
// (plan, implement, review, verify, approval, merge), crossed by one conveyor lane per work item. The item's crate runs down its lane, the robot of each agent working on it
// stands on the crate, and every station it passed keeps a stamp (done or failed, with the PR), so a lane read top to
// bottom is the item's lifecycle and its hand-offs between roles; a failed verdict draws a loop back up the lane. The
// engine runs the belts from the control booth. Live and replay are one view: the console at the bottom scrubs the
// line's run history and its right end is now. One theme of its own (the factory floor), not the host's.
// Display only: it takes the line as props; agents-line.ts computes every place, so this file only draws and animates.
import { Icon, ScrollView, type ToastApi } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Animated, Easing, PanResponder, Platform, Text, View } from "react-native";
import { AGENT_COLORS, agentWho, stateWord, visibleAgents, type CardAgent } from "../shared/agents";
import { boothChips, type RunRow, type RuntimeEntry } from "../shared/contracts";
import { EngineChips } from "./EngineChips";
import { FeedRetry } from "./FeedGate";
import type { Act } from "./act";
import { AgentProfile } from "./Agents";
import { crateBrief, robotBrief, shipBrief, type BriefTarget } from "./task-brief";
import { TaskBrief } from "./TaskBrief";
import { useRequests } from "./Requests";
import type { ShipItem, Supervisor } from "../shared/agents-line";
import {
  approvalMark, type ApprovalMark as ApprovalMarkData, bandTop, bobPhase, BOOTH_ROBOT_H, ROBOT, robotBox, CARD_H, chipBox, chipDy, chipText, STAMP_CHIP_DY, type Rect, HOLD_H, handBackLoop, laneBoxes, laneDraw, laneTops, type Loop, loopChevron, pileTop, reworkW, UNDER_X, PILE_BACK, SKIP_H, STAMP_GAP, STAMP_PR, TEXT_H, drawnCrew, escapeLeavesFull, eventAt, FACTORY, handBacks, handBackTone, hasIdleHead, holdsForYou, idleLabel, idleText, lanes, liveLanes, lineGeometry, logRows, nearestEvent, parseIssueInput, queueCounts, reworkLoop, shipAnimates, shipBackwardAfter, skipAt, stampAt, stampStyle, STATION_LABEL, STATIONS, taskLifeDraft, trackStops, trackTicks, visitsNow, wrapsOnShip,
  type Arrivals, type Crate, type EngineHead, type Geometry, type LineData, type ReplayEvent, type Stamp, type Station, type StationState, type Tone,
} from "./agents-line";
export { FACTORY };
import { ShipBelt } from "./ShipBelt";
import { AgentsTitleRow } from "./AgentsTitleRow";
import { Banner, Btn, IconButton, MONO, PickRow, Press, SettingInput, Sheet, Skeleton, TABULAR, UiContext, useUi, type C } from "./kit";
import { CHIP_IN_DELAY, CHIP_IN_MS, exitTo, FEELS, reduced, spring, springTo, useAnimatedValue, useBob, useCountPop, useMeter, usePresence, useRiderMotion } from "./motion";
import { optical, radius, space, type } from "./tokens";

// One choice in the range sheet; `key` names it (`day`, `week`, `month`, `issue:212`).
export type RangeChoice = { key: string; group: string; label: string; sub?: string };
export type ReplayProps = {
  range: string; rangeKey: string; live: boolean; choices: RangeChoice[]; rangeOpen: boolean; events: ReplayEvent[]; now: number; at: number; playing: boolean; speed: number; notice: string | null;
  onScrub(at: number): void; onPlay(): void; onSpeed(): void; onNext(): void; onNow(): void; onRangeOpen(open: boolean): void; onPick(key: string): void;
};

// The kit's tokens take the nearest factory part, so buttons, banners and the profile sheet are drawn in the same theme.
const F = FACTORY;
const FACTORY_C: C = {
  surface0: F.floor, surface1: F.panel, surface2: F.plate, border: F.edge, foreground: F.text, foregroundMuted: F.muted,
  accent: F.hazard, accentForeground: F.floor, statusSuccess: F.ok, statusWarning: F.warn, statusDanger: F.danger,
};
const toneColor = (t: Tone) => (t === "ok" ? F.ok : t === "warn" ? F.warn : t === "danger" ? F.danger : F.steel);
// The color of a word in a tone: the muted tone is text, so it takes the muted text color (steel is for lamps and lines).
const toneText = (t: Tone) => (t === "muted" ? F.muted : toneColor(t));
// Maintainer-attention states (warn, danger) carry stronger color and weight than routine states (ok, muted).
const isAttentionTone = (t: Tone) => t === "warn" || t === "danger";
const useNativeDriver = Platform.OS !== "web";
const SLAT = 10; // px between two slats of a belt
const FULL_SIDE = 140; // the station column opened on a phone
const SHORT_LABEL: Record<Station, string> = { plan: "Plan", implement: "Impl", review: "Review", verify: "Verify", approval: "Appr", merge: "Merge" };
const LOG_W = 280; // the log beside the line on wide
// The wrap's spring ends once it is within half a unit, not at Animated's default rest (0.001), which would hold the
// crate's drop back long after the wrap looks done.
const REST = { restDisplacementThreshold: 0.5, restSpeedThreshold: 0.5 };

// What the task brief a robot or a crate opens needs: the repository, the runs feed (the rows its actions act on), the
// runtime, who the maintainer is, and the action runner.
export type BriefEnv = { repo: string; runs: RunRow[] | null; runtime: RuntimeEntry[] | null; me: string | null; a: Act; toast: ToastApi };
// `push`: the line's push feed (apm.line.changed) failed or stalled, so the line no longer follows the engine until Retry.
type LineProps = { data: LineData | null; loading: boolean; error: string | null; onRetry(): void; push?: { error: string | null; retry(): void } | null; fresh: Arrivals; replay: ReplayProps; brief: BriefEnv; openAgent?: (agentId: string) => void; full?: boolean; onFull?(next: boolean): void; modeSwitch?: ReactNode };

export function AgentsLine(p: LineProps) {
  const ui = useUi();
  const factory = useMemo(() => ({ ...ui, c: FACTORY_C, base: FACTORY_C }), [ui]);
  const live = p.replay.live;
  // A robot or a crate opens the task brief (docs/design.md 10). The sheet is the host's, not the factory's, so it sits
  // outside the line's theme. The floor memoizes on the two openers, so they change only with the runs feed.
  const [target, setTarget] = useState<BriefTarget | null>(null);
  const runs = p.brief.runs;
  const onRobot = useCallback((a: CardAgent, c: Crate | null) => setTarget(robotBrief(a, c?.issue ?? null, c ? `#${c.issue} ${c.title}` : agentWho(a, "the repository"), runs)), [runs]);
  const onCrate = useCallback((c: Crate) => setTarget(crateBrief(c, runs)), [runs]);
  const onShip = useCallback((item: ShipItem) => {
    const next = shipBrief(item, runs);
    if (next) setTarget(next);
  }, [runs]);
  // The supervisor's profile sheet lives here, so the Escape key below knows when a sheet of the tab is open.
  const [profile, setProfile] = useState(false);
  const requests = useRequests();
  // The phone's Log sheet (the console's event label opens it in replay); it closes when replay returns to live.
  const [logOpen, setLogOpen] = useState(false);
  if (live && logOpen) setLogOpen(false);
  const logShown = logOpen && ui.compact;
  const sheetOpen = !!target || profile || logShown ||p.replay.rangeOpen || !!requests?.sheetOpen;
  const { full, onFull } = p;
  useEffect(() => {
    if (!full || !onFull || Platform.OS !== "web") return;
    const onKey = (e: KeyboardEvent) => { if (escapeLeavesFull({ full, sheetOpen, key: e.key })) onFull(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [full, onFull, sheetOpen]);
  return (
    <>
      <UiContext.Provider value={factory}>
        <Line {...p} onRobot={onRobot} onCrate={onCrate} onShip={onShip} profile={profile} onProfile={setProfile} logOpen={logOpen} onLogOpen={setLogOpen} />
      </UiContext.Provider>
      <TaskBrief repo={p.brief.repo} target={target} readOnly={!live} runtime={p.brief.runtime} me={p.brief.me} a={p.brief.a} toast={p.brief.toast} openAgent={live ? p.openAgent : undefined} onClose={() => setTarget(null)} />
      {/* Like the task brief, the Log sheet is the host's: it sits outside the line's theme. */}
      <LogSheet events={p.replay.events} at={p.replay.at} open={logShown && !live} onOpenChange={setLogOpen} />
    </>
  );
}

function Line(p: LineProps & { onRobot(a: CardAgent, c: Crate | null): void; onCrate(c: Crate): void; onShip(item: ShipItem): void; profile: boolean; onProfile(open: boolean): void; logOpen: boolean; onLogOpen(open: boolean): void }) {
  const { compact, reduceMotion } = useUi();
  const [width, setWidth] = useState(0);
  const live = p.replay.live;
  const { onRobot, onCrate, onShip } = p;
  const atEvent = p.replay.events[eventAt(p.replay.events, p.replay.at)];
  // A first frame (at or before the first event) and a backward scrub place
  // Ship belt crates at their target slots at once; forward replay and live
  // merges animate the choreography. Play, Next, and Now clear backward.
  const [backward, setBackward] = useState(false);
  const onScrub = useCallback((at: number) => { setBackward(shipBackwardAfter(at < p.replay.at ? "scrub-back" : "scrub-forward")); p.replay.onScrub(at); }, [p.replay]);
  const onPlay = useCallback(() => { setBackward(shipBackwardAfter("play")); p.replay.onPlay(); }, [p.replay]);
  const onNext = useCallback(() => { setBackward(shipBackwardAfter("next")); p.replay.onNext(); }, [p.replay]);
  const onNow = useCallback(() => { setBackward(shipBackwardAfter("now")); p.replay.onNow(); }, [p.replay]);
  const first = !live && eventAt(p.replay.events, p.replay.at) <= 0;
  const running = !!p.data?.engine.running && !p.loading;
  // The one ambient loop of the tab: the belts' slats run down while the engine runs, and stand still when it pauses.
  const tread = useAnimatedValue(0);
  useEffect(() => {
    if (!running || reduced("translate", reduceMotion)) { tread.stopAnimation(); return; }
    const loop = Animated.loop(Animated.timing(tread, { toValue: 1, duration: 600, easing: Easing.linear, useNativeDriver }));
    loop.start();
    return () => loop.stop();
  }, [running, reduceMotion, tread]);
  const idleHead = live && !!p.data && hasIdleHead(p.data.crates);
  const g = useMemo(() => (width ? lineGeometry(compact, width, idleHead) : null), [compact, width, idleHead]);
  return (
    <View style={{ flex: 1, backgroundColor: F.floor }}>
      <AgentsTitleRow modeSwitch={p.modeSwitch}>
        {live ? <ModeTag lamp={F.ok} label="Live" />
          : <ModeTag lamp={F.hazard} label={compact ? "Replay" : `Replay · ${atEvent?.clock ?? "start"}`} a11y={`Replay · ${atEvent?.clock ?? "start"}`} onNow={onNow} />}
        {p.onFull ? <IconButton icon={p.full ? "Minimize2" : "Maximize2"} label={p.full ? "Exit full screen" : "Full screen"} onPress={() => p.onFull?.(!p.full)} /> : null}
      </AgentsTitleRow>
      <Booth head={p.data?.engine ?? null} repo={p.data?.repo ?? []} supervisor={p.data?.supervisor ?? null} profile={p.profile} onProfile={p.onProfile} openAgent={live ? p.openAgent : undefined} onRobot={onRobot} loading={p.loading} error={!!p.error && !p.data} />
      {p.error ? <View style={{ paddingHorizontal: compact ? space[3] : space[4], paddingBottom: space[2] }}><Banner text="Couldn't read the engine's records" detail={p.error} onRetry={p.onRetry} /></View> : null}
      {live && p.push ? <View style={{ paddingHorizontal: compact ? space[3] : space[4], paddingBottom: space[2] }}><FeedRetry text={`Live updates stopped: ${p.push.error}`} what="live updates" onRetry={p.push.retry} /></View> : null}
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: space[2] }}>
        <View style={{ flexDirection: "row", gap: space[4], paddingHorizontal: compact ? 0 : space[4] }}>
          <View style={{ flex: 1, minWidth: 0 }} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
            {g ? <Floor g={g} live={live} data={p.data} loading={p.loading} tread={tread} fresh={p.fresh} first={first} backward={!live && backward} onRobot={onRobot} onCrate={onCrate} onShip={onShip} /> : null}
          </View>
          {compact ? null : <Log events={p.replay.events} at={p.replay.at} />}
        </View>
      </ScrollView>
      <ReplayBar {...p.replay} onScrub={onScrub} onPlay={onPlay} onNext={onNext} onNow={onNow} logOpen={p.logOpen} onLogOpen={p.onLogOpen} />
    </View>
  );
}

// Live, or the replayed time; in replay it is also the way back to now (the phone has no Now button).
// On a phone the replay tag reads `Replay` alone (the console's event label shows the time), so the title row fits; `a11y` keeps the time.
function ModeTag({ lamp, label, a11y = label, onNow }: { lamp: string; label: string; a11y?: string; onNow?(): void }) {
  const { touch } = useUi();
  const body = (
    <>
      <Lamp color={lamp} size={8} glow />
      <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.meta.fontSize, fontWeight: "700", color: F.text, fontVariant: TABULAR, letterSpacing: 0.5 }}>{label}</Text>
      {onNow ? <Icon name="X" size={12} color={F.muted} /> : null}
    </>
  );
  const look = { height: touch ? 32 : 24, flexShrink: 1, minWidth: 0, flexDirection: "row" as const, alignItems: "center" as const, gap: space[1] + optical, paddingHorizontal: space[2], borderRadius: radius.control, borderWidth: 1, borderColor: F.edge, backgroundColor: F.panel };
  if (!onNow) return <View style={look}>{body}</View>;
  return <Press accessibilityRole="button" accessibilityLabel={`${a11y}. Back to now`} onPress={onNow} hitSlop={6} style={look}>{body}</Press>;
}

// An indicator lamp. `glow` lights it (a soft halo); unlit lamps are flat.
function Lamp({ color, size, glow = false }: { color: string; size: number; glow?: boolean }) {
  return <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color, boxShadow: glow ? `0 0 ${size}px ${color}` : undefined }} />;
}

// A phone press target is at least 44 px tall. `reach` grows a control's press area with padding and an equal negative margin, so
// the drawing and the layout stay the same. react-native-web ignores `hitSlop` on Pressable, so `hitSlop` is not used on a phone.
const TARGET = 44;
const reach = (v: number, h = 0) => ({ paddingVertical: v, paddingHorizontal: h, marginVertical: -v, marginHorizontal: -h });
const reachTo = (drawn: number) => Math.max(0, Math.ceil((TARGET - drawn) / 2));
// A crate stands `floor` px above the foot of its row (crateFloor in agents-line.ts), and the lane clips below the Merge row.
// So the crate grows down by that room only, and up by the rest. The riders row (zIndex 1) stays above the upward part.
const crateReach = (drawn: number, floor: number) => {
  const down = Math.min(floor, Math.max(0, TARGET - drawn));
  const up = Math.max(0, TARGET - drawn - down);
  return { paddingTop: up, paddingBottom: down, marginTop: -up, marginBottom: -down };
};

// Four rivets in the corners of a steel panel.
function Rivets() {
  return (
    <>
      {[[4, 4], [4, null], [null, 4], [null, null]].map(([l, t], n) => (
        <View key={n} pointerEvents="none" style={{ position: "absolute", width: 4, height: 4, borderRadius: radius.pill, backgroundColor: F.edge,
          ...(l === null ? { right: 4 } : { left: l }), ...(t === null ? { bottom: 4 } : { top: t }) }} />
      ))}
    </>
  );
}

// The supervisor's robot in the booth. Its label names the mode and the state. Live, with Paseo navigation, a press opens
// its conversation; in replay (its agent may be archived) or without Paseo navigation, a press opens its profile.
function SupervisorRobot({ sup, openAgent, profile, onProfile: setProfile }: { sup: Supervisor; openAgent?: (agentId: string) => void; profile: boolean; onProfile(open: boolean): void }) {
  const agent: CardAgent = { id: sup.agentId ?? "supervisor", name: "supervisor", role: "setup", provider: sup.provider, model: null, status: sup.status, since: sup.since, open: null };
  const label = `Supervisor, ${sup.mode} mode, ${stateWord(agent)}`;
  const body = <Robot agent={agent} h={BOOTH_ROBOT_H} phase={bobPhase(agent.id)} />;
  const id = sup.agentId;
  const { compact } = useUi();
  const slop = compact ? { style: reach(reachTo(BOOTH_ROBOT_H), 4) } : { hitSlop: 8 };
  if (openAgent && id) return <Press accessibilityRole="button" accessibilityLabel={`${label}. Open its conversation`} title={`Supervisor, ${sup.mode}`} onPress={() => openAgent(id)} hover={false} {...slop}>{body}</Press>;
  return (
    <>
      <Press accessibilityRole="button" accessibilityLabel={`${label}. Open profile`} title={`Supervisor, ${sup.mode}`} onPress={() => setProfile(true)} hover={false} {...slop}>{body}</Press>
      {profile ? <AgentProfile agent={agent} refText="the repository" roleLabel="Supervisor" onOpen={null} onClose={() => setProfile(false)} /> : null}
    </>
  );
}

// The control booth: the engine's lamp and word, its facts, the supervisor, and the robots that work for the whole repository (setup).
function Booth({ head, repo, supervisor, profile, onProfile, openAgent, onRobot, loading, error }: { head: EngineHead | null; repo: CardAgent[]; supervisor: Supervisor | null; profile: boolean; onProfile(open: boolean): void; openAgent?: (agentId: string) => void; onRobot(a: CardAgent, c: Crate | null): void; loading: boolean; error: boolean }) {
  const { compact } = useUi();
  const tone: Tone = error ? "danger" : head?.tone ?? "muted";
  const word = error ? "No records" : loading ? "Loading" : head?.word ?? "Idle";
  const facts = head?.facts.join(" · ") ?? "";
  const chips = boothChips(head);
  return (
    <View accessibilityLabel={`Engine, ${word}${facts ? `, ${facts}` : ""}`} style={{ marginHorizontal: compact ? space[3] : space[4], marginBottom: space[2], paddingVertical: compact ? space[1] : space[2], paddingHorizontal: space[3], borderRadius: radius.card, backgroundColor: F.panel, borderWidth: 1, borderColor: F.edge,
      flexDirection: "row", alignItems: "center", gap: space[3] }}>
      <Rivets />
      <View style={{ flex: 1, minWidth: 0, gap: optical, flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center", columnGap: space[3] }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] + optical }}>
          <Lamp color={toneColor(tone)} size={10} glow={tone !== "muted"} />
          <Text style={{ fontSize: type.caption.fontSize, fontWeight: "700", color: F.muted, letterSpacing: 1 }}>ENGINE</Text>
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "700", color: toneText(tone) }}>{word}</Text>
        </View>
        {chips.length ? <EngineChips chips={chips} label={facts} /> : null}
      </View>
      {repo.length || supervisor ? (
        <View style={{ flexDirection: "row", gap: space[1] + optical }}>
          {supervisor ? <SupervisorRobot sup={supervisor} openAgent={openAgent} profile={profile} onProfile={onProfile} /> : null}
          {repo.map((a) => (
            <Press key={a.id} accessibilityRole="button" accessibilityLabel={`${agentWho(a, "the repository")}, ${stateWord(a)}. Open`} title={agentWho(a, "the repository")} onPress={() => onRobot(a, null)} hover={false} {...(compact ? { style: reach(reachTo(BOOTH_ROBOT_H), 4) } : { hitSlop: 8 })}>
              <Robot agent={a} h={BOOTH_ROBOT_H} phase={bobPhase(a.id)} />
            </Press>
          ))}
        </View>
      ) : null}
    </View>
  );
}

/* ---------- The floor: station rows crossed by item lanes ---------- */

/* eslint-disable apm/no-style-literal -- the drawn factory scene (floor, lanes, crates, robots): its shapes are sized to the drawing, not to the UI scale */
// Memoized: a replay step changes only the time, not the frame, so Play at 60x does not render every lane each step.
const Floor = memo(FloorView);
function FloorView({ g, live, data, loading, tread, fresh, first, backward, onRobot, onCrate, onShip }: { g: Geometry; live: boolean; data: LineData | null; loading: boolean; tread: Animated.Value; fresh: Arrivals; first: boolean; backward: boolean; onRobot(a: CardAgent, c: Crate | null): void; onCrate(c: Crate): void; onShip(item: ShipItem): void }) {
  const { reduceMotion } = useUi();
  const animates = shipAnimates({ first, backward, reduceMotion });
  const [expanded, setExpanded] = useState(false);
  const crates = useMemo(() => data?.crates ?? [], [data]);
  // Live, no lane folds: a lane with no agent states why it waits. Replay keeps the queue fold.
  const shown = useMemo(() => (live ? liveLanes(g, crates) : lanes(g, crates, expanded)), [live, g, crates, expanded]);
  const folds = useMemo(() => (live ? 0 : lanes(g, crates, false).queue.length), [live, g, crates]);
  const x = new Map(shown.lanes.map((c, i) => [c.issue, i * g.laneW]));
  // A crate that just shipped keeps the lane it had until it lands in the bin and the lane fades out. One that shipped
  // from the queue had no lane: it leaves the pile and only the Shipped count pops.
  const key = `${expanded}/${g.laneW}/${g.fit}`;
  const [seen, setSeen] = useState({ data, key, x });
  const leaving = crates.filter((c) => fresh.left.has(c.issue) && seen.x.has(c.issue));
  const leaveX = new Map(leaving.map((c) => [c.issue, seen.x.get(c.issue)!]));
  // The lanes that wrap and drop their crate: the belt crate of the same issue enters after them.
  const handoff = new Set(leaving.filter((c) => wrapsOnShip(fresh.left.has(c.issue), animates)).map((c) => c.issue));
  if (seen.data !== data || seen.key !== key) setSeen({ data, key, x: new Map([...x, ...leaveX]) });
  const extra = shown.queue.length || (expanded && folds) ? 1 : 0;
  const contentW = Math.max((shown.lanes.length + extra) * g.laneW, g.laneW);
  const stations = new Map((data?.stations ?? []).map((s) => [s.station, s]));
  const ships = useMemo(() => data?.shipItems ?? [], [data]);
  const seamY = bandTop(g, STATIONS.length);
  return (
    <View style={{ height: g.height, flexDirection: "row" }} aria-busy={loading}>
      <Rows g={g} />
      <StationColumn g={g} stations={stations} loading={loading} shipped={data && !loading ? data.shipped : null} />
      <View style={{ flex: 1, minWidth: 0, height: g.height }}>
        <ScrollView horizontal style={{ height: seamY }} showsHorizontalScrollIndicator={false}>
          <View style={{ width: contentW, height: seamY }}>
            {[...shown.lanes, ...leaving].map((c) => (
              <Lane key={c.issue} g={g} crate={c} x={x.get(c.issue) ?? leaveX.get(c.issue) ?? null} tread={tread} fresh={fresh} animates={animates} onRobot={(a) => onRobot(a, c)} onCrate={() => onCrate(c)} />
            ))}
            {shown.queue.length ? <QueueLane g={g} queue={shown.queue} x={shown.lanes.length * g.laneW} onPress={() => setExpanded(true)} /> : null}
            {expanded && folds ? <FoldLane g={g} x={shown.lanes.length * g.laneW} onPress={() => setExpanded(false)} /> : null}
          </View>
        </ScrollView>
        <ShipBelt g={g} ships={ships} tread={tread} freshShips={fresh.ships} handoff={handoff} first={first} backward={backward} onShip={onShip} />
      </View>
      {!loading && data && !shown.lanes.length && !shown.queue.length ? (
        <Text style={{ position: "absolute", left: g.side, right: 0, top: bandTop(g, 0) + 32, textAlign: "center", fontSize: type.body.fontSize, color: F.muted }}>No work on the line</Text>
      ) : null}
    </View>
  );
}

// The floor under the lanes: one row per station, alternating, and the Shipped row with a hazard edge.
function Rows({ g }: { g: Geometry }) {
  return (
    <>
      {STATIONS.map((s, i) => (
        <View key={s} pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: bandTop(g, i), height: g.bandH, backgroundColor: i % 2 ? F.floorAlt : F.floor, borderTopWidth: 1, borderColor: F.edge }} />
      ))}
      <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: bandTop(g, STATIONS.length), height: g.binH, backgroundColor: F.belt, borderTopWidth: 2, borderStyle: "dashed", borderColor: F.hazard }} />
    </>
  );
}

// The station plates down the left: lamp, name, the engine's word in its tone and the slots; the Shipped count at the
// bottom pops when a crate lands in the bin.
function StationColumn({ g, stations, loading, shipped }: { g: Geometry; stations: Map<Station, StationState>; loading: boolean; shipped: number | null }) {
  const { reduceMotion } = useUi();
  const pop = useCountPop(shipped ?? 0, reduceMotion);
  // On a phone the plates are short (lamp, short label, slots); pressing the column opens the full plates over the lanes
  // until the next press.
  const [full, setFull] = useState(false);
  const short = g.compact && !full;
  // The head cell sits at the top of the scroll content, so it grows downward only. `zIndex: 1` keeps the grown part above the first plate.
  const headReach = Math.max(0, TARGET - g.headH);
  const plates = (
    <View style={{ width: g.compact && full ? FULL_SIDE : g.side, backgroundColor: F.plate, borderRightWidth: 2, borderColor: F.edge, ...(g.compact ? { position: "absolute", left: 0, top: 0, bottom: 0 } : null) }}>
      {g.compact ? (
        // Only the head cell is the button, so each plate below keeps its own accessible label.
        <Press accessibilityRole="button" accessibilityLabel={full ? "Stations, full names. Press to shorten" : "Stations. Press for full names"} onPress={() => setFull((f) => !f)} hover={false} dim={false}
          style={{ height: g.headH + headReach, marginBottom: -headReach, zIndex: 1, justifyContent: "flex-end", paddingHorizontal: short ? 4 : space[2], paddingBottom: 3 + headReach }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 2 }}>
            <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 9, fontWeight: "800", color: F.muted, letterSpacing: 0.2 }}>{short ? "STN" : "STATION"}</Text>
            <Icon name={short ? "ChevronsRight" : "ChevronsLeft"} size={10} color={F.muted} />
          </View>
        </Press>
      ) : (
        <View style={{ height: g.headH, justifyContent: "flex-end", paddingHorizontal: space[2], paddingBottom: 6 }}>
          <Text numberOfLines={1} style={{ fontSize: type.caption.fontSize, fontWeight: "800", color: F.muted, letterSpacing: 1 }}>STATION</Text>
        </View>
      )}
      {STATIONS.map((s) => {
        const st = stations.get(s);
        const tone = st?.tone ?? "muted";
        const attn = isAttentionTone(tone);
        const badge = st?.slots && !loading ? (
          <View style={{ paddingHorizontal: 3, paddingVertical: 1, borderRadius: 4, backgroundColor: F.panel, borderWidth: 1, borderColor: F.edge }}>
            <Text numberOfLines={1} style={{ fontSize: 9, lineHeight: 11, color: F.muted, fontFamily: MONO, fontVariant: TABULAR }}>{st.slots}</Text>
          </View>
        ) : null;
        const shortBadge = badge ? <View style={{ alignSelf: "flex-start" }}>{badge}</View> : null;
        const detail = loading ? <View style={{ width: "80%" }}><Skeleton h={8} r={2} /></View>
          : <Text numberOfLines={1} style={{ fontSize: type.caption.fontSize, lineHeight: type.caption.lineHeight, fontWeight: attn ? "700" : "500", color: attn ? toneText(tone) : F.muted }}>{st?.word ?? "—"}</Text>;
        return (
          <View key={s} accessibilityLabel={loading ? STATION_LABEL[s] : `${STATION_LABEL[s]}, ${st?.word ?? "no state"}${st?.slots ? `, ${st.slots}` : ""}`} style={{ height: g.bandH, paddingHorizontal: short ? 4 : space[2], paddingVertical: short ? 4 : space[2], justifyContent: "center", gap: short ? 3 : 4, borderTopWidth: 1, borderColor: F.edge }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: short ? 3 : 4 }}>
              <Lamp color={s === "merge" && tone === "ok" ? F.merge : toneColor(tone)} size={8} glow={tone !== "muted"} />
              <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: g.compact ? (short ? 9 : 10) : type.caption.fontSize, fontWeight: "800", color: s === "merge" ? F.merge : F.text, letterSpacing: g.compact ? 0 : 0.2 }}>{(short ? SHORT_LABEL[s] : STATION_LABEL[s]).toUpperCase()}</Text>
              {short ? null : badge}
            </View>
            {short && !loading ? shortBadge : detail}
          </View>
        );
      })}
      <View
        accessibilityLabel={shipped === null ? "Shipped" : `Shipped: ${shipped}`}
        style={{
          height: g.binH, paddingHorizontal: short ? 4 : space[2],
          flexDirection: g.compact ? "column" : "row", alignItems: g.compact ? "flex-start" : "center", justifyContent: "center",
          gap: g.compact ? 1 : 6, borderTopWidth: 2, borderStyle: "dashed", borderColor: F.hazard, backgroundColor: F.belt,
        }}
      >
        <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: g.compact ? 9 : type.caption.fontSize, fontWeight: "800", color: F.text, letterSpacing: g.compact ? 0 : 0.5 }}>{short ? "SHIP" : "SHIPPED"}</Text>
        {shipped === null ? null : <Animated.Text style={{ fontSize: g.compact ? 13 : 16, fontWeight: "800", color: F.ok, fontFamily: MONO, ...pop }}>{shipped}</Animated.Text>}
      </View>
    </View>
  );
  return <View style={{ width: g.side, zIndex: g.compact ? 2 : 1 }}>{plates}</View>;
}

// One item's lane: its head (number and title), its conveyor running down through the stations with the part already
// travelled lit, a stamp at every station it passed, a loop up the lane for each hand-back, and the crate with its
// robots at its station. The crate rides to a new station on translateY with an ease-in-out curve in the time of `glide`
// for one row and of `flow` for more, interruptible; the lane slides sideways when the order changes; a new lane fades in with its crate dropping in;
// a shipped crate drops into the bin and the lane fades out on the exit curve.
function Lane({ g, crate: c, x, tread, fresh, animates, onRobot, onCrate }: { g: Geometry; crate: Crate; x: number | null; tread: Animated.Value; fresh: Arrivals; animates: boolean; onRobot(a: CardAgent): void; onCrate(): void }) {
  const { reduceMotion } = useUi();
  const noMove = reduced("translate", reduceMotion);
  const isNew = fresh.crates.has(c.issue);
  const leaving = fresh.left.has(c.issue);
  const wraps = wrapsOnShip(leaving, animates);
  // A robot that left the crate stays on it until its fade-out ends; nothing leaves on the first render. Presence follows
  // the crate's whole crew: a robot that only moved into the +N chip is not drawn, and does not fade.
  const { shown: crew, gone } = usePresence(c.agents, (a) => a.id, false);
  const riders = drawnCrew(crew, visibleAgents(c.agents).shown);
  // The crate and its robots (the drawn ones, leaving included) are one group, centered in the row: the crate moves when
  // the first robot joins or the last one is gone. The marks of its own station stand with them (`laneTops`).
  const approval = approvalMark(c);
  const top = laneTops(g, c.station, riders.length > 0, laneDraw(c, c.station, riders.length)).crate;
  const ax = useAnimatedValue(x ?? 0);
  const y = useAnimatedValue(isNew && !noMove ? top - 24 : top);
  const opacity = useAnimatedValue(isNew ? 0 : 1);
  // The wrap: 0 open, 1 wrapped. A shipping crate wraps first, then drops into the ship belt.
  const wrap = useAnimatedValue(0);
  const lastTop = useRef(isNew ? top - 24 : top);

  useEffect(() => { if (isNew) springTo(opacity, 1, "glide"); }, [isNew, opacity]);
  useEffect(() => {
    if (x === null) return;
    if (noMove) ax.setValue(x);
    else springTo(ax, x, "glide");
  }, [x, noMove, ax]);
  const [arrived, setArrived] = useState(c.station);
  const rest = noMove ? c.station : arrived;
  const station = c.station;
  useEffect(() => {
    const from = lastTop.current;
    lastTop.current = top;
    const out = () => { if (leaving) exitTo(opacity, 0, "glide"); };
    if (from === top) { out(); return; }
    if (noMove) { y.setValue(top); out(); return; }
    const drop = () => Animated.timing(y, { toValue: top, duration: FEELS[Math.abs(top - from) > g.bandH ? "flow" : "glide"].ms, easing: Easing.inOut(Easing.cubic), useNativeDriver })
      .start(({ finished }) => { if (finished) { setArrived(station); out(); } });
    // An interrupted wrap (a newer frame, an unmounted lane) never starts the drop.
    if (wraps) Animated.spring(wrap, { toValue: 1, ...spring("snap"), ...REST, useNativeDriver }).start(({ finished }) => { if (finished) drop(); });
    else drop();
  }, [top, station, leaving, wraps, noMove, g.bandH, y, opacity, wrap]);
  useEffect(() => () => { ax.stopAnimation(); y.stopAnimation(); opacity.stopAnimation(); wrap.stopAnimation(); }, [ax, y, opacity, wrap]);
  // The marks of the crate's own station follow the crate once it has settled, not while it glides, so a robot never passes
  // over them on its way: they are drawn where the crate stood (`rest`). Every top below comes from `laneTops`, and the
  // hand-back loops end at the boxes of `laneBoxes`, the numbers the tests check.
  const draw = laneDraw(c, rest, riders.length);
  const place = laneTops(g, rest, riders.length > 0, draw);
  const boxes = laneBoxes(g, draw);
  const rework = place.rework !== null ? reworkLoop(c) : null;

  const seamY = bandTop(g, STATIONS.length);
  const trackTop = g.headH + 4;
  const trackH = seamY - trackTop - 4;
  const trackLeft = (g.laneW - g.track) / 2;
  const slat = tread.interpolate({ inputRange: [0, 1], outputRange: [-SLAT, 0] });
  // The lit part of the belt reaches the middle of the crate: what the item has travelled.
  const lit = y.interpolate({ inputRange: [trackTop - g.crateH / 2, trackTop + trackH - g.crateH / 2], outputRange: [0, 1], extrapolate: "clamp" });
  const urgent = c.waitsOnYou || c.agents.some((a) => a.status === "attention");
  const idle = idleLabel(c);
  const idleAttn = !!c.idle && isAttentionTone(c.idle.tone);
  return (
    <Animated.View pointerEvents={leaving ? "none" : "box-none"} style={{ position: "absolute", left: 0, top: 0, width: g.laneW, height: seamY, zIndex: leaving ? 2 : 1, opacity, transform: [{ translateX: ax }] }}>
      {/* The head opens the same task brief as the crate. Its label holds the idle text, which the button hides from the reader. */}
      <Press accessibilityRole="button" accessibilityLabel={[[`#${c.issue}`, c.title].filter(Boolean).join(" "), idleText(c), "Open task brief"].filter(Boolean).join(". ")} onPress={onCrate} hover={false} dim={false}
        style={{ height: g.headH, paddingHorizontal: 6, paddingTop: g.compact ? 5 : 7, justifyContent: "flex-start", borderRightWidth: 1, borderColor: F.edge }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          {urgent ? <Lamp color={F.hazard} size={6} glow /> : null}
          <Text numberOfLines={1} style={{ fontSize: g.compact ? 11 : type.meta.fontSize, lineHeight: g.compact ? 14 : type.meta.lineHeight, fontWeight: "800", color: F.text, fontFamily: MONO, fontVariant: TABULAR }}>#{c.issue}</Text>
        </View>
        <Text numberOfLines={1} style={{ fontSize: g.compact ? 9 : 10, lineHeight: g.compact ? 12 : 13, color: F.muted }}>{c.title}</Text>
        {idle ? (
          <View {...{ title: idleText(c) ?? undefined }} style={{ marginTop: 2 }}>
            <Text numberOfLines={1} style={{ fontSize: 9, lineHeight: 12, fontWeight: idleAttn ? "700" : "500", color: idleAttn ? toneText(c.idle!.tone) : F.muted }}>{idle}</Text>
          </View>
        ) : null}
      </Press>
      <View pointerEvents="none" style={{ position: "absolute", left: trackLeft, top: trackTop, width: g.track, height: trackH, borderRadius: 3, backgroundColor: F.belt, overflow: "hidden" }}>
        <Animated.View style={{ position: "absolute", left: 0, right: 0, top: 0, height: trackH + SLAT, transform: [{ translateY: slat }] }}>
          {Array.from({ length: Math.ceil(trackH / SLAT) + 1 }, (_, n) => <View key={n} style={{ height: 2, marginBottom: SLAT - 2, backgroundColor: F.tread }} />)}
        </Animated.View>
        <Animated.View style={{ position: "absolute", left: 0, right: 0, top: 0, height: trackH, backgroundColor: F.ok, opacity: 0.28, transformOrigin: "50% 0%", transform: [{ scaleY: lit }] }} />
      </View>
      <View pointerEvents="none" style={{ position: "absolute", left: trackLeft - 2, top: trackTop + trackH - 1, width: g.track + 4, height: 4, borderRadius: 2, backgroundColor: F.roller }} />
      {handBacks(c).map((h, n) => <HandBack key={n} loop={handBackLoop(g, boxes, h.from, h.to)} tone={handBackTone(h.from)} />)}
      {rework ? <HandBack key="rework" loop={handBackLoop(g, boxes, rework.from, rework.to, true)} /> : null}
      {rework && place.rework !== null ? <ReworkMark key="rework-mark" g={g} top={place.rework} text={rework.text} /> : null}
      {STATIONS.map((s) => {
        // A recorded zero-reviewer plan marks the Review station skipped, also while the crate waits there.
        if (s === "review") {
          const skip = skipAt(c);
          if (skip && place.skip !== null) return <SkipMark key={s} g={g} skip={skip} top={place.skip} />;
        }
        // Approval leaves no stamp: the lane shows the explicit decision text instead.
        if (s === "approval") {
          return approval && place.approval !== null ? <ApprovalMark key={s} g={g} mark={approval} top={place.approval} /> : null;
        }
        // `place.stamps` holds the stamps of `laneDraw` (none at the crate's station): the set the loops reach.
        const y = place.stamps[s];
        const at = y === undefined ? null : stampAt(c, s);
        return at && y !== undefined ? <StampMark key={s} g={g} stamp={at.stamp} visits={at.visits} top={y} fresh={fresh.stamps.has(`${c.issue}/${at.index}`)} /> : null;
      })}
      {place.hold !== null ? <HoldTag key="hold" g={g} top={place.hold} /> : null}
      {place.card !== null ? <MergeMark key="merge-progress" g={g} top={place.card} /> : null}
      <CrateRider g={g} crate={c} y={y} wrap={wrap} riders={riders} gone={gone} floor={c.station === "shipped" ? 0 : bandTop(g, STATIONS.indexOf(c.station) + 1) - top - g.crateH} freshRobots={fresh.robots} onRobot={onRobot} onCrate={onCrate} />
    </Animated.View>
  );
}

// A station's stamp in a lane: a ring with a check (done, green) or a cross (failed, red), the PR it handled and how
// often the crate passed. A stamp just set pops in (`pop`): the hand-off from this station's role to the next.
function StampMark({ g, stamp: t, visits, top, fresh }: { g: Geometry; stamp: Stamp; visits: number; top: number; fresh: boolean }) {
  const { reduceMotion } = useUi();
  const grow = fresh && !reduced("scale", reduceMotion);
  const scale = useAnimatedValue(grow ? 0.4 : 1);
  const opacity = useAnimatedValue(fresh ? 0 : 1);
  useEffect(() => {
    if (!fresh) return;
    springTo(scale, 1, "pop");
    springTo(opacity, 1, "snap");
  }, [fresh, scale, opacity]);
  const style = stampStyle(t);
  const color = toneColor(style.tone);
  const size = g.stamp;
  return (
    <Animated.View pointerEvents="none" accessibilityLabel={`${STATION_LABEL[t.station]} ${style.label}${t.pr ? `, PR ${t.pr}` : ""}`}
      style={{ position: "absolute", left: 0, width: g.laneW, top, alignItems: "center", gap: STAMP_GAP, opacity, transform: [{ scale }] }}>
      <View style={{ width: size, height: size, borderRadius: size / 2, borderWidth: 2, borderColor: color, backgroundColor: F.floor, alignItems: "center", justifyContent: "center" }}>
        <Icon name={style.icon} size={12} color={color} />
      </View>
      {t.pr ? <Text style={{ fontSize: 9, lineHeight: STAMP_PR, fontWeight: "700", color: F.muted, fontFamily: MONO, backgroundColor: F.floor, paddingHorizontal: 2 }}>{t.pr}</Text> : null}
      {visits > 1 ? <Chip text={chipText("×", visits)} box={chipBox({ x: (g.laneW - size) / 2, y: 0, w: size, h: size }, "right", STAMP_CHIP_DY)} /> : null}
    </Animated.View>
  );
}

// A recorded zero-reviewer plan for the crate's PR: the Review station was deliberately skipped. The pill sits where a
// review stamp would, in live and in replay; the task brief carries the plan's full reason.
function SkipMark({ g, skip, top }: { g: Geometry; skip: NonNullable<Crate["reviewSkip"]>; top: number }) {
  return (
    <View pointerEvents="none" accessibilityLabel={`Review skipped for PR ${skip.pr}, ${skip.reason}`}
      style={{ position: "absolute", left: 0, width: g.laneW, top, alignItems: "center" }}>
      <View style={{ height: SKIP_H, justifyContent: "center", paddingHorizontal: 8, borderRadius: 8, borderWidth: 1, borderColor: F.muted, backgroundColor: F.floor }}>
        <Text style={{ fontSize: g.compact ? 9 : 10, lineHeight: TEXT_H, fontWeight: "800", color: F.muted, letterSpacing: 0.5 }}>SKIP</Text>
      </View>
    </View>
  );
}

// The approval state as an icon at the Approval station: a raised hand (awaiting), a check (approved) or a cross
// (rejected), with the approver under a decision. The accessible label keeps the full wording.
function ApprovalMark({ g, mark, top }: { g: Geometry; mark: ApprovalMarkData; top: number }) {
  const color = mark.tone === "hazard" ? F.hazard : toneColor(mark.tone);
  const size = g.ring;
  return (
    <View pointerEvents="none" accessibilityLabel={mark.a11y}
      style={{ position: "absolute", left: 0, width: g.laneW, top, alignItems: "center", gap: g.ringGap }}>
      <View style={{ width: size, height: size, borderRadius: size / 2, borderWidth: 2, borderColor: color, backgroundColor: F.floor, alignItems: "center", justifyContent: "center" }}>
        <Icon name={mark.icon} size={12} color={color} />
      </View>
      {mark.under ? <Text numberOfLines={1} style={{ maxWidth: g.laneW - 2 * UNDER_X, textAlign: "center", fontSize: 9, lineHeight: g.under, fontWeight: "700", color: F.muted, backgroundColor: F.floor, paddingHorizontal: 2 }}>{mark.under}</Text> : null}
    </View>
  );
}

// The Rework mark of a recorded merge hand-back, in the Merge cell: a counter-clockwise arrow and `Rework` in a pill with
// the SKIP pill's height, border and radius, in the danger tone, drawn `reworkW` wide. Its side padding is 4 px (the
// SKIP pill has 8), so the icon and the word fit that width, and an 80 px lane keeps room for the red loop (`HandBack`),
// which starts at the pill's left edge.
function ReworkMark({ g, top, text }: { g: Geometry; top: number; text: string }) {
  return (
    <View pointerEvents="none" accessibilityLabel={text}
      style={{ position: "absolute", left: 0, width: g.laneW, top, alignItems: "center" }}>
      <View style={{ width: reworkW(g), height: SKIP_H, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 3, paddingHorizontal: 4, borderRadius: 8, borderWidth: 1, borderColor: F.danger, backgroundColor: F.floor }}>
        <Icon name="RotateCcw" size={10} color={F.danger} />
        <Text numberOfLines={1} style={{ fontSize: g.compact ? 9 : 10, lineHeight: TEXT_H, fontWeight: "800", color: F.danger }}>{text}</Text>
      </View>
    </View>
  );
}

// Merge in progress at the foot of the lane: the crate's PR has an active merge
// attempt. An approved crate with no `merge` waits at Merge with no progress.
function MergeMark({ g, top }: { g: Geometry; top: number }) {
  const { reduceMotion } = useUi();
  return (
    <View pointerEvents="none" accessibilityLabel="Merge in progress"
      style={{ position: "absolute", left: 0, width: g.laneW, top, alignItems: "center" }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 6, height: CARD_H, borderRadius: 10, borderWidth: 1, borderColor: F.merge, backgroundColor: F.floor }}>
        {reduceMotion ? <Icon name="LoaderCircle" size={11} color={F.merge} /> : <ActivityIndicator size="small" color={F.merge} style={{ transform: [{ scale: 0.6 }], width: 11, height: 11 }} />}
        <Text numberOfLines={1} style={{ fontSize: g.compact ? 9 : 10, fontWeight: "800", color: F.merge }}>Merging</Text>
      </View>
    </View>
  );
}

// A hand-back: a loop on the lane's left from the mark that sent the item back up to the station it went back to
// (`handBackLoop`). Each arm is 2 px thick and centered on its y, and stops at the box it reaches. The chevron box comes
// from `loopChevron` and stays inside the lane. Red for a failure, amber for review findings.
function HandBack({ loop: l, tone = "danger" }: { loop: Loop; tone?: "warn" | "danger" }) {
  const color = toneColor(tone);
  const half = (l.bottom - l.top) / 2;
  const arm = { position: "absolute", left: 0, height: half + 1, borderLeftWidth: 2, borderColor: color } as const;
  const chev = loopChevron(l);
  return (
    <View pointerEvents="none" style={{ position: "absolute", left: l.x, top: l.top - 1, width: Math.max(l.topEnd, l.bottomEnd) - l.x, height: l.bottom - l.top + 2 }}>
      <View style={{ ...arm, top: 0, width: l.topEnd - l.x, borderTopWidth: 2, borderTopLeftRadius: 4 }} />
      <View style={{ ...arm, bottom: 0, width: l.bottomEnd - l.x, borderBottomWidth: 2, borderBottomLeftRadius: 4 }} />
      <View style={{ position: "absolute", left: chev.x - l.x, top: chev.y - (l.top - 1), width: chev.w, height: chev.h, borderRadius: chev.w / 2, backgroundColor: F.floor, alignItems: "center", justifyContent: "center" }}>
        <Icon name="ChevronUp" size={chev.w} color={color} />
      </View>
    </View>
  );
}

// The crate at its station with its robots on it, on the lane's translateY.
// `riders`: the drawn crew, leaving robots included (the lane places the crate from them). `floor`: the room under the crate.
function CrateRider({ g, crate: c, y, wrap, riders, gone, floor, freshRobots, onRobot, onCrate }: { g: Geometry; crate: Crate; y: Animated.Value; wrap: Animated.Value; riders: readonly { key: string; item: CardAgent; leaving: boolean }[]; gone(key: string): void; floor: number; freshRobots: ReadonlySet<string>; onRobot(a: CardAgent): void; onCrate(): void }) {
  const { hidden } = visibleAgents(c.agents);
  const label = [`#${c.issue} ${c.title}`, `at ${c.station}`, ...(c.prs.length ? [`PR ${c.prs.join(", ")}`] : []), ...c.agents.map((a) => `${agentWho(a, `#${c.issue}`)}, ${stateWord(a)}`),
    ...(holdsForYou(c) ? ["waits on you"] : []), ...(c.paused ? ["waiting for quota"] : [])].join("; ");
  const riderH = g.riderH;
  const dy = chipDy(g);
  const anchor = { x: 0, y: riderH, w: g.crateW, h: g.crateH };
  const visits = c.station === "shipped" ? 1 : visitsNow(c);
  // After a robot arrives, the crate's chips scale in from 0 (CHIP_IN_DELAY to CHIP_IN_DELAY + CHIP_IN_MS). Not on the
  // first render (nothing is fresh then), never under reduce motion.
  const { reduceMotion } = useUi();
  const arrived = riders.filter((e) => freshRobots.has(`${c.issue}/${e.key}`)).map((e) => e.key).join(" ");
  const chipScale = useAnimatedValue(1);
  useEffect(() => {
    if (!arrived || reduced("scale", reduceMotion)) { chipScale.setValue(1); return; }
    chipScale.setValue(0);
    const grow = Animated.timing(chipScale, { toValue: 1, delay: CHIP_IN_DELAY, duration: CHIP_IN_MS, easing: Easing.out(Easing.cubic), useNativeDriver });
    grow.start();
    return () => { grow.stop(); chipScale.setValue(1); };
  }, [arrived, reduceMotion, chipScale]);
  const phase = bobPhase(c.issue);
  const body = (
    <View style={{ width: g.crateW, height: riderH + g.crateH }}>
      {/* The riders stand above the crate's press area, so a press on a robot never opens the crate. */}
      <View style={{ height: riderH, flexDirection: "row", alignItems: "flex-end", justifyContent: "center", zIndex: 1 }}>
        {riders.map((e, n) => <Rider key={e.key} agent={e.item} h={riderH} phase={phase} paused={!!c.paused} fresh={freshRobots.has(`${c.issue}/${e.key}`)} leaving={e.leaving} onGone={() => gone(e.key)} overlap={n > 0} onOpen={() => onRobot(e.item)} label={`${agentWho(e.item, `#${c.issue}`)}, ${stateWord(e.item)}. Open`} />)}
      </View>
      <Press accessibilityRole="button" accessibilityLabel={`${label}. Open`} title={`#${c.issue} ${c.title}`} onPress={onCrate} hover={false}
        style={g.compact ? crateReach(g.crateH, floor) : undefined}>
        <CrateBox g={g} label={`#${c.issue}`} sub={c.prs.length ? `${c.prs[c.prs.length - 1]}${c.prs.length > 1 ? ` +${c.prs.length - 1}` : ""}` : null} />
      </Press>
      {/* The wrap of a crate that ships: two straps across the crate, fading in before it drops into the ship belt. */}
      <Animated.View pointerEvents="none" style={{ position: "absolute", left: 0, top: riderH, width: g.crateW, height: g.crateH, opacity: wrap }}>
        <View style={{ position: "absolute", left: 0, right: 0, top: g.crateH / 2 - 2, height: 4, backgroundColor: F.mergeEdge }} />
        <View style={{ position: "absolute", top: 0, bottom: 0, left: g.crateW / 2 - 2, width: 4, backgroundColor: F.mergeEdge }} />
      </Animated.View>
      {hidden.length ? <Chip text={chipText("+", hidden.length)} box={chipBox(anchor, "right", dy.more)} scale={chipScale} /> : null}
      {visits > 1 ? <Chip text={chipText("×", visits)} box={chipBox(anchor, "right", dy.visits)} scale={chipScale} /> : null}
      {c.paused ? <Chip icon="Hourglass" tone={F.warn} box={chipBox(anchor, "left", dy.hourglass)} scale={chipScale} /> : null}
    </View>
  );
  return (
    <Animated.View style={{ position: "absolute", left: (g.laneW - g.crateW) / 2, top: -riderH, transform: [{ translateY: y }] }}>
      {body}
    </Animated.View>
  );
}

// The queue: the quiet crates (no robot, not waiting on you) folded into one lane of piles, one per station. Pressing
// it opens them as lanes.
function QueueLane({ g, queue, x, onPress }: { g: Geometry; queue: Crate[]; x: number; onPress(): void }) {
  const counts = queueCounts(queue);
  return (
    <Press accessibilityRole="button" accessibilityLabel={`Show ${queue.length} queued items`} onPress={onPress} hover={false}
      style={{ position: "absolute", left: x, top: 0, width: g.laneW, height: g.height }}>
      <View style={{ height: g.headH, paddingHorizontal: 6, justifyContent: "center" }}>
        <Text style={{ fontSize: type.meta.fontSize, fontWeight: "800", color: F.text, fontFamily: MONO }}>+{queue.length}</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
          <Text style={{ fontSize: 10, color: F.muted }}>queued</Text>
          <Icon name="ChevronsRight" size={10} color={F.muted} />
        </View>
      </View>
      {STATIONS.map((s, i) => (counts[i] ? (
        <View key={s} style={{ position: "absolute", left: (g.laneW - g.crateW) / 2, top: pileTop(g, s) }}><Pile g={g} count={counts[i]} /></View>
      ) : null))}
    </Press>
  );
}

function FoldLane({ g, x, onPress }: { g: Geometry; x: number; onPress(): void }) {
  return (
    <Press accessibilityRole="button" accessibilityLabel="Fold the queued items" onPress={onPress} hover={false}
      style={{ position: "absolute", left: x, top: 0, width: g.laneW, height: g.headH, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: 2 }}>
      <Icon name="ChevronsLeft" size={12} color={F.muted} />
      <Text style={{ fontSize: type.meta.fontSize, fontWeight: "700", color: F.text }}>Fold</Text>
    </Press>
  );
}

// Crates stacked, with their count stencilled on the front.
function Pile({ g, count }: { g: Geometry; count: number }) {
  return (
    <View style={{ width: g.crateW, height: g.crateH }}>
      <View style={{ position: "absolute", left: 4, top: -PILE_BACK, width: g.crateW, height: g.crateH, borderRadius: 3, backgroundColor: F.crateEdge }} />
      <View style={{ position: "absolute", left: 2, top: -3, width: g.crateW, height: g.crateH, borderRadius: 3, backgroundColor: F.crateEdge, borderWidth: 1, borderColor: F.crate }} />
      <CrateBox g={g} label={`+${count}`} sub={null} />
    </View>
  );
}

// A kraft crate: a frame, the item's number stencilled on it and a label with its PR (the latest, +n for more).
function CrateBox({ g, label, sub }: { g: Geometry; label: string; sub: string | null }) {
  return (
    <View style={{ width: g.crateW, height: g.crateH, borderRadius: 3, backgroundColor: F.crate, borderWidth: 2, borderColor: F.crateEdge, alignItems: "center", justifyContent: "center", gap: 1 }}>
      <View pointerEvents="none" style={{ position: "absolute", left: 2, right: 2, top: 2, bottom: 2, borderWidth: 1, borderColor: F.crateEdge, borderRadius: 1, opacity: 0.6 }} />
      <Text numberOfLines={1} style={{ fontSize: g.compact ? 12 : 14, lineHeight: g.compact ? 13 : 16, fontWeight: "900", color: F.crateInk, fontFamily: MONO, fontVariant: TABULAR }}>{label}</Text>
      {sub ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 2, paddingHorizontal: 3, borderRadius: 2, backgroundColor: F.sticker }}>
          <Icon name="GitPullRequest" size={8} color={F.crateInk} />
          <Text style={{ fontSize: 9, lineHeight: 11, fontWeight: "700", color: F.crateInk, fontFamily: MONO, fontVariant: TABULAR }}>{sub}</Text>
        </View>
      ) : null}
    </View>
  );
}

// The tag for a crate held for the maintainer (an approval waits on you). It stands in the Approval cell's group, over the
// crate and its robots (`laneTops`), so it never covers a robot or the crate.
function HoldTag({ g, top }: { g: Geometry; top: number }) {
  return (
    <View pointerEvents="none" style={{ position: "absolute", left: 0, width: g.laneW, top, alignItems: "center" }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 6, height: HOLD_H, borderRadius: 3, backgroundColor: F.hazard }}>
        <Icon name="Hand" size={11} color={F.floor} />
        <Text style={{ fontSize: 11, fontWeight: "800", color: F.floor }}>You</Text>
      </View>
    </View>
  );
}

// The one lane chip: a count (`×2`, `+3`) or an icon (the quota hourglass); only the tone differs. Its place comes from `chipBox`.
// `scale`: a crate's chips scale in after a robot arrives.
function Chip({ text, icon, tone, box, scale }: { text?: string; icon?: string; tone?: string; box: Rect; scale?: Animated.Value }) {
  return (
    <Animated.View style={{ position: "absolute", left: box.x, top: box.y, height: box.h, width: box.w, borderRadius: box.w / 2, backgroundColor: F.plate, borderWidth: 1, borderColor: tone ?? F.edge, alignItems: "center", justifyContent: "center", transform: scale ? [{ scale }] : undefined }}>
      {icon ? <Icon name={icon} size={10} color={tone ?? F.text} /> : <Text style={{ fontSize: 10, fontWeight: "700", color: F.text, fontVariant: TABULAR }}>{text}</Text>}
    </Animated.View>
  );
}

// A robot that just stepped onto the crate drops onto it; one already there stands still (and bobs while it works); one
// that left fades out on the exit curve and is then removed (reduce motion keeps only the fades).
function Rider({ agent, h, phase, paused, fresh, leaving, onGone, overlap, onOpen, label }: { agent: CardAgent; h: number; phase: number; paused: boolean; fresh: boolean; leaving: boolean; onGone(): void; overlap: boolean; onOpen(): void; label: string }) {
  const { reduceMotion, compact } = useUi();
  const style = useRiderMotion({ leaving, fresh, reduceMotion, onGone });
  // On a phone the target grows up and down only, so two overlapping robots keep their own target.
  const slop = compact ? { style: reach(reachTo(h)) } : { hitSlop: 4 };
  const box = robotBox(h);
  return (
    <Animated.View pointerEvents={leaving ? "none" : "auto"} style={[style, { marginLeft: overlap ? box.step - box.w : 0 }]}>
      <Press accessibilityRole="button" accessibilityLabel={label} onPress={onOpen} hover={false} {...slop}>
        <View style={{ opacity: paused && agent.status !== "attention" ? 0.55 : 1 }}><Robot agent={agent} h={h} phase={paused ? null : phase} /></View>
      </Press>
    </Animated.View>
  );
}

// The agent as a robot, drawn from the promo video (docs/design.md 10.3) at the scale that fits a box `h` px tall
// (`robotBox`): an antenna whose lamp says its state (green running, amber asking, dark idle), a rounded head in the
// agent's provider and role color, a dark visor with two light eyes, and a body at 75 % opacity. While the agent asks, the
// eyes turn amber and a dashed amber ring surrounds it. While it runs, the drawing bobs with the cycle shifted by `phase`
// (null: it stands still); the box, and so the press target, stays still.
function Robot({ agent: a, h, phase }: { agent: CardAgent; h: number; phase: number | null }) {
  const { reduceMotion } = useUi();
  const box = robotBox(h);
  const bob = useBob(phase !== null && a.status === "running", box.bob, phase ?? 0, reduceMotion);
  const u = box.u;
  const fill = AGENT_COLORS[a.provider][a.role];
  const asks = a.status === "attention";
  const lamp = a.status === "running" ? F.ok : asks ? F.warn : F.roller;
  const eye = asks ? F.warn : F.eye;
  // A shape in drawing units: x, y, width, height and corner radius.
  const at = (x: number, y: number, w: number, hh: number, r = 0) => ({ position: "absolute" as const, left: x * u, top: y * u, width: w * u, height: hh * u, borderRadius: r * u });
  const { ring } = ROBOT;
  const ringD = 2 * ring.r + ring.stroke;
  return (
    <View style={{ width: box.w, height: h }}>
      <Animated.View style={[{ position: "absolute", left: 0, top: box.top, width: box.w, height: ROBOT.h * u }, bob]}>
        <View style={{ ...at(19, 2, 2, 7), backgroundColor: fill }} />
        <View style={{ ...at(17, 0, 6, 6, 3), backgroundColor: lamp, boxShadow: a.status !== "idle" ? `0 0 ${6 * u}px ${lamp}` : undefined }} />
        <View style={{ ...at(4, 9, 32, 22, 7), backgroundColor: fill }} />
        <View style={{ ...at(9, 14, 22, 11, 4), backgroundColor: F.visor }} />
        <View style={{ ...at(12.6, 17.1, 4.8, 4.8, 2.4), backgroundColor: eye }} />
        <View style={{ ...at(22.6, 17.1, 4.8, 4.8, 2.4), backgroundColor: eye }} />
        <View style={{ ...at(11, 33, 18, 9, 3), backgroundColor: fill, opacity: 0.75 }} />
        {asks ? <View pointerEvents="none" style={{ ...at(ring.cx - ringD / 2, ring.cy - ringD / 2, ringD, ringD, ringD / 2), borderWidth: Math.max(1, ring.stroke * u), borderStyle: "dashed", borderColor: F.warn }} /> : null}
      </Animated.View>
    </View>
  );
}

/* eslint-enable apm/no-style-literal */

/* ---------- The log (wide) and the replay console ---------- */

// The rows of the Log, wide and phone: the last events up to the shown time, newest first, the current one marked.
// In the sheet (`host`) the text takes the host theme, because the sheet is the host's and not the factory's.
function LogRows({ events, at, host }: { events: ReplayEvent[]; at: number; host?: boolean }) {
  const { c } = useUi();
  const ink = host ? c.foreground : F.text;
  const dim = host ? c.foregroundMuted : F.muted;
  const rows = logRows(events, at);
  return rows.length ? (
    <>
      {rows.map((e, n) => (
        <View key={`${e.at}-${n}`} style={{ flexDirection: "row", gap: space[2], paddingLeft: space[2], borderLeftWidth: 2, borderColor: n === 0 ? F.hazard : "transparent" }}>
          <Text style={{ fontSize: type.meta.fontSize, color: dim, fontFamily: MONO }}>{e.clock}</Text>
          <Text numberOfLines={2} style={{ flex: 1, fontSize: type.meta.fontSize, color: n === 0 ? ink : dim }}>{e.what}</Text>
        </View>
      ))}
    </>
  ) : <Text style={{ fontSize: type.meta.fontSize, color: dim }}>No events yet</Text>;
}

// Wide only, beside the line; the phone reads the same rows in the Log sheet.
function Log({ events, at }: { events: ReplayEvent[]; at: number }) {
  return (
    <View style={{ width: LOG_W, alignSelf: "flex-start", borderRadius: radius.card, backgroundColor: F.panel, borderWidth: 1, borderColor: F.edge, paddingVertical: space[2], paddingHorizontal: space[3], gap: space[1] }}>
      <Rivets />
      <Text style={{ fontSize: type.caption.fontSize, fontWeight: "800", color: F.muted, letterSpacing: 1, marginBottom: optical }}>LOG</Text>
      <LogRows events={events} at={at} />
    </View>
  );
}

// The phone's Log: the console's event label opens it in replay.
function LogSheet({ events, at, open, onOpenChange }: { events: ReplayEvent[]; at: number; open: boolean; onOpenChange(open: boolean): void }) {
  return (
    <Sheet title="Log" open={open} onOpenChange={onOpenChange}>
      <View style={{ gap: space[1], paddingHorizontal: space[4], paddingBottom: space[3] }}>
        <LogRows events={events} at={at} host />
      </View>
    </Sheet>
  );
}

// The console under the line: play or pause, the track (one tick per event, a broken line over a long quiet gap,
// now at the right end), next event, speed and Now. The knob and the played part move by transform only.
function ReplayBar(p: ReplayProps & { logOpen: boolean; onLogOpen(open: boolean): void }) {
  const { compact, reduceMotion } = useUi();
  const [width, setWidth] = useState(0);
  // The track's fraction (0..1) while a finger drags the knob; the frame is read when it lifts.
  const [drag, setDrag] = useState<number | null>(null);
  const live = p.live;
  const i = eventAt(p.events, p.at);
  const { x, broken } = trackStops(p.events, p.now, 30 * 60_000);
  const shownI = drag === null ? i : nearestEvent(x, drag);
  const showLive = live && drag === null;
  const fraction = drag !== null ? drag : live ? 1 : i < 0 ? 0 : x[i];
  const k = useMeter(fraction, reduceMotion);
  const event = p.events[shownI];
  const ticks = trackTicks(x, width, 8);
  // The responder is made once, so it reads the newest track through a ref.
  const [pan] = useState(() => {
    const g = { node: null as View | null, left: 0, x: [] as number[], width: 0, events: [] as ReplayEvent[], onScrub: (_at: number) => {} };
    const measure = () => g.node?.measureInWindow((px: number) => { g.left = px; });
    const fractionOf = (pageX: number) => Math.min(1, Math.max(0, (pageX - g.left) / Math.max(1, g.width)));
    return {
      g,
      measure,
      handlers: PanResponder.create({
        // A tap stays with the tick under it; only a mostly sideways move of 4 px or more takes the gesture.
        onMoveShouldSetPanResponder: (_, s) => Math.abs(s.dx) > 4 && Math.abs(s.dx) > Math.abs(s.dy),
        onPanResponderGrant: () => measure(),
        onPanResponderMove: (e) => setDrag(fractionOf(e.nativeEvent.pageX)),
        onPanResponderRelease: (e) => {
          const n = nearestEvent(g.x, fractionOf(e.nativeEvent.pageX));
          setDrag(null);
          if (n >= 0) g.onScrub(g.events[n].at);
        },
        onPanResponderTerminate: () => setDrag(null),
      }).panHandlers,
    };
  });
  useEffect(() => { Object.assign(pan.g, { x, width, events: p.events, onScrub: p.onScrub }); }, [pan, x, width, p.events, p.onScrub]);
  return (
    <View style={{ borderTopWidth: 1, borderColor: F.edge, backgroundColor: F.panel, paddingHorizontal: compact ? space[3] : space[4], paddingTop: space[2], paddingBottom: space[3], gap: space[2] }}>
      <RangeSheet {...p} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Btn kind="secondary" label={p.range} iconRight="ChevronDown" a11y={`Range: ${p.range}`} onPress={() => p.onRangeOpen(true)} />
        <View style={{ flex: 1, minWidth: 0 }}>
          {(() => {
            const label = showLive ? "Now" : event ? `${event.clock} · ${event.what}` : "Start";
            const text = <Text numberOfLines={compact ? 2 : 1} style={{ textAlign: "right", fontSize: type.meta.fontSize, color: showLive ? F.muted : F.text, fontFamily: MONO }}>{label}</Text>;
            // On a phone in replay the label opens the Log sheet; live and wide keep plain text.
            return compact && !live ? (
              <Press accessibilityRole="button" accessibilityLabel={`Show log: ${label}`} title="Show log" onPress={() => p.onLogOpen(true)} hover={false} hitSlop={8}>{text}</Press>
            ) : text;
          })()}
        </View>
      </View>
      {p.notice ? (
        <Text accessibilityLabel={p.notice} numberOfLines={2} style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: F.muted }}>{p.notice}</Text>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? optical : space[2] }}>
        <IconButton icon={p.playing ? "Pause" : "Play"} label={p.playing ? "Pause" : "Play"} onPress={p.onPlay} pressed={p.playing} />
        <View ref={(n) => { pan.g.node = n; }} {...pan.handlers} style={{ flex: 1, height: 32, justifyContent: "center", marginHorizontal: space[2] }} onLayout={(e) => { setWidth(e.nativeEvent.layout.width); pan.measure(); }}
          accessibilityRole="adjustable" accessibilityLabel="History" aria-valuetext={showLive ? "Now" : event?.clock ?? "Start"}>
          {x.map((at, n) => {
            const to = n + 1 < x.length ? x[n + 1] : 1;
            return <View key={n} style={{ position: "absolute", left: at * width, width: (to - at) * width, height: 0, borderTopWidth: 2, borderStyle: broken[n] ? "dashed" : "solid", borderColor: F.edge }} />;
          })}
          <Animated.View pointerEvents="none" style={{ position: "absolute", left: 0, width: 1, height: 2, backgroundColor: F.hazard, transformOrigin: "0% 50%", transform: [{ scaleX: k.interpolate({ inputRange: [0, 1], outputRange: [0, Math.max(1, width)] }) }] }} />
          {ticks.map((t) => {
            const e = p.events[t.last];
            const label = t.count > 1 ? `${t.count} events, the last ${e.clock} · ${e.what}` : `${e.clock} · ${e.what}`;
            return (
              <Press key={t.last} accessibilityRole="button" accessibilityLabel={label} title={label} hover={false} hitSlop={{ top: 12, bottom: 12, left: 4, right: 4 }}
                onPress={() => p.onScrub(e.at)} style={{ position: "absolute", left: t.left - 4, width: 8, height: 16, alignItems: "center", justifyContent: "center" }}>
                <View style={{ width: 2, height: 10, borderRadius: radius.control, backgroundColor: t.last <= shownI || showLive ? F.text : F.steel }} />
              </Press>
            );
          })}
          <View style={{ position: "absolute", right: -4, width: 8, height: 8, borderRadius: radius.control - optical, backgroundColor: F.ok }} />
          <Animated.View pointerEvents="none" style={{ position: "absolute", left: -8, width: 16, height: 16, borderRadius: radius.control - optical, borderWidth: 2, borderColor: F.panel, backgroundColor: F.hazard,
            transform: [{ translateX: k.interpolate({ inputRange: [0, 1], outputRange: [0, Math.max(1, width)] }) }] }} />
        </View>
        <IconButton icon="SkipForward" label="Next event" onPress={p.onNext} />
        <Btn kind="quiet" label={`${p.speed}×`} a11y={`Speed ${p.speed} times`} onPress={p.onSpeed} />
        {compact ? null : <Btn kind="secondary" label="Now" icon="Radio" a11y="Back to now" disabled={live} onPress={p.onNow} />}
      </View>
    </View>
  );
}

// The range choices: three rolling presets and Task life, an issue number the maintainer types.
function RangeSheet(p: ReplayProps) {
  const [draft, setDraft] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const submit = (text: string) => {
    const n = parseIssueInput(text);
    if (n === null) { setInvalid(true); return; }
    setInvalid(false);
    p.onPick(`issue:${n}`);
  };
  // When the sheet opens, start from the current issue range so the maintainer sees what is shown; on any
  // other range, or when the sheet closes, drop the old draft and error so neither greets the next open.
  const onOpenChange = (open: boolean) => {
    // The field is uncontrolled: a new default value shows only with a new reset key.
    setDraft(taskLifeDraft(open ? p.rangeKey : null));
    setResetKey((n) => n + 1);
    setInvalid(false);
    p.onRangeOpen(open);
  };
  return (
    <Sheet title="Range" open={p.rangeOpen} onOpenChange={onOpenChange}>
      <View>
        {p.choices.map((c) => (
          <PickRow key={c.key} label={c.label} sub={c.sub} current={c.key === p.rangeKey} onPress={() => p.onPick(c.key)} />
        ))}
      </View>
      <View style={{ gap: space[2], paddingHorizontal: space[4], paddingTop: space[3] }}>
        <Text style={{ fontSize: type.caption.fontSize, fontWeight: "700", color: F.muted, letterSpacing: 1 }}>TASK LIFE</Text>
        <SettingInput value={draft} onChangeText={(t) => { setDraft(t); if (invalid) setInvalid(false); }} placeholder="Issue number" label="Task life issue number" invalid={invalid} mono resetKey={resetKey}
          keyboardType="numeric" returnKeyType="done" onSubmitEditing={() => submit(draft)} />
        {invalid ? <Text style={{ fontSize: type.meta.fontSize, color: F.danger }}>Enter a positive issue number.</Text> : null}
        <Btn kind="secondary" label="Show task life" a11y="Show task life" onPress={() => submit(draft)} />
      </View>
    </Sheet>
  );
}
