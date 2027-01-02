// The Agents tab as a production line (docs/design.md section 10), seen from above: six station rows
// (plan, implement, review, verify, approval, merge), crossed by one conveyor lane per work item. The item's crate runs down its lane, the robot of each agent working on it
// stands on the crate, and every station it passed keeps a stamp (done or failed, with the PR), so a lane read top to
// bottom is the item's lifecycle and its hand-offs between roles; a failed verdict draws a loop back up the lane. The
// engine runs the belts from the control booth. The line is live only; the footer under it opens one issue's history
// (the task brief). One theme of its own (the factory floor), not the host's.
// Display only: it takes the line as props; agents-line.ts computes every place, so this file only draws and animates.
import { Icon, ScrollView, type ToastApi } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Animated, Easing, Platform, Text, View } from "react-native";
import { agentWho, stateWord, visibleAgents, type CardAgent } from "../shared/agents";
import { boothChips, type EngineChipAction, type HostSample, type QueuedJob, type RunRow, type RuntimeEntry } from "../shared/contracts";
import { hostItems } from "./host-line";
import { EngineChips } from "./EngineChips";
import { OpenRunsContext } from "./RepoEngines";
import { FeedRetry } from "./FeedGate";
import { KeptMark } from "./KeptMark";
import type { Act } from "./act";
import { AgentProfile } from "./Agents";
import { crateBrief, issueBrief, robotBrief, shipBrief, type BriefTarget } from "./task-brief";
import { TaskBrief } from "./TaskBrief";
import { useRequests } from "./Requests";
import type { ShipItem, Supervisor } from "../shared/agents-line";
import {
  approvalMark, type ApprovalMark as ApprovalMarkData, bandTop, BOOTH_ROBOT_H, CARD_H, chipBox, chipDy, chipText, STAMP_CHIP_DY, type Rect, HOLD_H, handBackLoop, laneBoxes, laneDraw, laneTops, type Loop, loopChevron, reworkW, UNDER_X, SKIP_H, STAMP_GAP, STAMP_PR, TEXT_H, drawnCrew, escapeLeavesFull, FACTORY, handBacks, handBackTone, hasIdleHead, holdsForYou, idleLabel, idleText, dropMs, laneExit, laneGroups, type LaneIssue, laneSlots, PLANNED_W, lineGeometry, parseIssueInput, reworkLoop, shiftHoldMs, shipAnimates, skipAt, stampAt, stampStyle, STATION_LABEL, STATIONS, visitsNow, wrapsOnShip,
  type Arrivals, type Crate, type EngineHead, type Geometry, type LaneDraw, type LineData, type Stamp, type Station, type StationState, type Tone,
} from "./agents-line";
export { FACTORY };
import { useKept } from "./kept";
import { Robot } from "./Robot";
import { bobPhase, robotBox } from "./robot-geometry";
import { ShipBelt } from "./ShipBelt";
import { AgentsTitleRow } from "./AgentsTitleRow";
import { useT, type MessageKey } from "./i18n";
import { Banner, Btn, IconButton, MONO, Press, SettingInput, Skeleton, TABULAR, UiContext, useUi, type C } from "./kit";
import { CHIP_IN_DELAY, CHIP_IN_MS, exitTo, reduced, spring, springTo, useAnimatedValue, useCountPop, usePresence, useRiderMotion } from "./motion";
import { optical, radius, space, type } from "./tokens";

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
const SHORT_LABEL: Record<Station, MessageKey> = {
  plan: "agents.stationShort.plan",
  implement: "agents.stationShort.implement",
  review: "agents.stationShort.review",
  verify: "agents.stationShort.verify",
  approval: "agents.stationShort.approval",
  merge: "agents.stationShort.merge",
};
// The wrap's spring ends once it is within half a unit, not at Animated's default rest (0.001), which would hold the
// crate's drop back long after the wrap looks done.
const REST = { restDisplacementThreshold: 0.5, restSpeedThreshold: 0.5 };

// What the task brief a robot or a crate opens needs: the repository, the runs feed (the rows its actions act on), the
// runtime, who the maintainer is, and the action runner.
export type BriefEnv = { repo: string; runs: RunRow[] | null; queued?: QueuedJob[] | null; runtime: RuntimeEntry[] | null; me: string | null; a: Act; toast: ToastApi };
// `push`: the line's push feed (apm.line.changed) failed or stalled, so the line no longer follows the engine until Retry.
// `inboxError`: the shell's inbox feed failed or stalled before its first event; Retry retries the shell subscription.
// `keptAt`: the save time while the line on screen is kept data (client/kept-read.ts).
// `host`: the host-load sample of the plugin server (apm.host.sample), or null while there is none.
type LineProps = { keptAt?: number | null; data: LineData | null; host?: HostSample | null; issues?: ReadonlyMap<number, LaneIssue>; loading: boolean; error: string | null; onRetry(): void; push?: { error: string | null; retry(): void } | null; inboxError?: { error: string | null; retry(): void } | null; fresh: Arrivals; brief: BriefEnv; openAgent?: (agentId: string) => void; full?: boolean; onFull?(next: boolean): void; modeSwitch?: ReactNode };

export function AgentsLine(p: LineProps) {
  const ui = useUi();
  const t = useT();
  const factory = useMemo(() => ({ ...ui, c: FACTORY_C, base: FACTORY_C }), [ui]);
  // A robot, a crate or the footer's Issue history opens the task brief (docs/design.md 10). The sheet is the host's, not
  // the factory's, so it sits outside the line's theme. The floor memoizes on the two openers, so they change only with the runs feed.
  const [target, setTarget] = useState<BriefTarget | null>(null);
  const runs = p.brief.runs;
  const onRobot = useCallback((a: CardAgent, c: Crate | null) => setTarget(robotBrief(a, c?.issue ?? null, c ? `#${c.issue} ${c.title}` : agentWho(a, t("common.theRepository")), runs)), [runs, t]);
  const onCrate = useCallback((c: Crate) => setTarget(crateBrief(c, runs)), [runs]);
  const onShip = useCallback((item: ShipItem) => {
    const next = shipBrief(item, runs);
    if (next) setTarget(next);
  }, [runs]);
  // The supervisor's profile sheet lives here, so the Escape key below knows when a sheet of the tab is open.
  const [profile, setProfile] = useState(false);
  const onIssue = useCallback((issue: number) => setTarget(issueBrief(issue)), []);
  const requests = useRequests();
  // The footer's issue field holds no sheet: Escape in it leaves full screen like anywhere else on the line.
  const sheetOpen = !!target || profile || !!requests?.sheetOpen;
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
        <Line {...p} onRobot={onRobot} onCrate={onCrate} onShip={onShip} onIssue={onIssue} profile={profile} onProfile={setProfile} />
      </UiContext.Provider>
      <TaskBrief repo={p.brief.repo} target={target} runs={p.brief.runs} queued={p.brief.queued ?? null} runtime={p.brief.runtime} me={p.brief.me} a={p.brief.a} toast={p.brief.toast} openAgent={p.openAgent} onClose={() => setTarget(null)} />
    </>
  );
}

function PushBanner({ push, inboxError }: { push?: { error: string | null; retry(): void } | null; inboxError?: { error: string | null; retry(): void } | null }) {
  const { compact } = useUi();
  const t = useT();
  if (!push && !inboxError) return null;
  const pad = { paddingHorizontal: compact ? space[3] : space[4], paddingBottom: space[2] };
  return (
    <>
      {push ? <View style={pad}><FeedRetry text={t("agents.line.liveUpdatesStopped", { error: push.error ?? "" })} what={t("agents.line.liveUpdatesWhat")} onRetry={push.retry} /></View> : null}
      {inboxError ? <View style={pad}><FeedRetry text={t("agents.line.inboxStopped", { error: inboxError.error ?? "" })} what={t("agents.line.inboxWhat")} onRetry={inboxError.retry} /></View> : null}
    </>
  );
}

function Line(p: LineProps & { onRobot(a: CardAgent, c: Crate | null): void; onCrate(c: Crate): void; onShip(item: ShipItem): void; onIssue(issue: number): void; profile: boolean; onProfile(open: boolean): void }) {
  const { compact, reduceMotion } = useUi();
  const t = useT();
  const openRuns = useContext(OpenRunsContext);
  const [width, setWidth] = useState(0);
  const { onRobot, onCrate, onShip } = p;
  const running = !!p.data?.engine.running && !p.loading;
  // The one ambient loop of the tab: the belts' slats run down while the engine runs, and stand still when it pauses.
  const tread = useAnimatedValue(0);
  useEffect(() => {
    if (!running || reduced("translate", reduceMotion)) { tread.stopAnimation(); return; }
    const loop = Animated.loop(Animated.timing(tread, { toValue: 1, duration: 600, easing: Easing.linear, useNativeDriver, isInteraction: false }));
    loop.start();
    return () => loop.stop();
  }, [running, reduceMotion, tread]);
  const idleHead = !!p.data && hasIdleHead(p.data.crates);
  const g = useMemo(() => (width ? lineGeometry(compact, width, idleHead) : null), [compact, width, idleHead]);
  return (
    <View style={{ flex: 1, backgroundColor: F.floor }}>
      <AgentsTitleRow modeSwitch={p.modeSwitch}>
        <LiveTag />
        {p.onFull ? <IconButton icon={p.full ? "Minimize2" : "Maximize2"} label={t(p.full ? "agents.line.exitFullScreen" : "agents.line.fullScreen")} onPress={() => p.onFull?.(!p.full)} /> : null}
      </AgentsTitleRow>
      <Booth head={p.data?.engine ?? null} repo={p.data?.repo ?? []} supervisor={p.data?.supervisor ?? null} host={p.host ?? null} profile={p.profile} onProfile={p.onProfile} openAgent={p.openAgent} onRobot={onRobot} onAction={(action) => { if (action === "attention") openRuns(p.brief.repo, undefined, "attention"); }} loading={p.loading} error={!!p.error && !p.data} />
      {p.error ? <View style={{ paddingHorizontal: compact ? space[3] : space[4], paddingBottom: space[2] }}><Banner text={t("agents.line.readError")} detail={p.error} onRetry={p.onRetry} /></View> : null}
      <KeptMark at={p.keptAt ?? null} />
      <PushBanner push={p.push} inboxError={p.inboxError} />
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: space[2] }}>
        <View style={{ paddingHorizontal: compact ? 0 : space[4] }}>
          <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
            {g ? <Floor g={g} data={p.data} issues={p.issues} loading={p.loading} tread={tread} fresh={p.fresh} onRobot={onRobot} onCrate={onCrate} onShip={onShip} /> : null}
          </View>
        </View>
      </ScrollView>
      <HistoryFooter onIssue={p.onIssue} />
    </View>
  );
}

// The title row's tag: the line is live.
function LiveTag() {
  const { touch } = useUi();
  const t = useT();
  return (
    <View style={{ height: touch ? 32 : 24, flexShrink: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space[1] + optical, paddingHorizontal: space[2], borderRadius: radius.control, borderWidth: 1, borderColor: F.edge, backgroundColor: F.panel }}>
      <Lamp color={F.ok} size={8} glow />
      <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.meta.fontSize, fontWeight: "700", color: F.text, fontVariant: TABULAR, letterSpacing: 0.5 }}>{t("agents.line.live")}</Text>
    </View>
  );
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

// The supervisor's robot in the booth. Its label names the mode and the state. With Paseo navigation a press opens its
// conversation; without it, a press opens its profile.
function SupervisorRobot({ sup, openAgent, profile, onProfile: setProfile }: { sup: Supervisor; openAgent?: (agentId: string) => void; profile: boolean; onProfile(open: boolean): void }) {
  const t = useT();
  const agent: CardAgent = { id: sup.agentId ?? "supervisor", name: "supervisor", role: "setup", provider: sup.provider, model: null, status: sup.status, since: sup.since, open: null };
  const label = t("agents.booth.supervisorLabel", { mode: sup.mode, state: stateWord(agent) });
  const body = <Robot provider={agent.provider} role={agent.role} state={agent.status} h={BOOTH_ROBOT_H} phase={bobPhase(agent.id)} />;
  const id = sup.agentId;
  const { compact } = useUi();
  const slop = compact ? { style: reach(reachTo(BOOTH_ROBOT_H), 4) } : { hitSlop: 8 };
  if (openAgent && id) return <Press accessibilityRole="button" accessibilityLabel={t("agents.booth.openConversationA11y", { label })} title={t("agents.booth.supervisorTitle", { mode: sup.mode })} onPress={() => openAgent(id)} hover={false} {...slop}>{body}</Press>;
  return (
    <>
      <Press accessibilityRole="button" accessibilityLabel={t("agents.booth.openProfileA11y", { label })} title={t("agents.booth.supervisorTitle", { mode: sup.mode })} onPress={() => setProfile(true)} hover={false} {...slop}>{body}</Press>
      {profile ? <AgentProfile agent={agent} refText={t("common.theRepository")} roleLabel={t("common.supervisor")} onOpen={null} onClose={() => setProfile(false)} /> : null}
    </>
  );
}

// The booth's host-load gauges: a short label and a value per metric the host can read. Display only, no motion: the
// values change in place every 15 s. On a wide screen the gauges stand right of the engine word (they wrap in their own
// box); on a phone they are the last row under the chips. `row`: this place is the row under the chips (phone only).
function HostGauges({ host, row }: { host: HostSample | null; row: boolean }) {
  const { compact } = useUi();
  const t = useT();
  const items = hostItems(host, t);
  if (!items.length || row !== compact) return null;
  return (
    <View accessible accessibilityLabel={t("agents.booth.host.a11y", { items: items.map((i) => `${i.label} ${i.value}`).join(", ") })}
      style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", justifyContent: compact ? "flex-start" : "flex-end", columnGap: space[3], rowGap: optical, flexShrink: 1, minWidth: 0 }}>
      {items.map((i) => (
        <View key={i.key} style={{ flexDirection: "row", alignItems: "baseline", gap: space[1] }}>
          <Text style={{ fontSize: type.caption.fontSize, fontWeight: "700", color: F.muted, letterSpacing: 1 }}>{i.label}</Text>
          <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: F.text, fontVariant: TABULAR }}>{i.value}</Text>
        </View>
      ))}
    </View>
  );
}

// The control booth: the engine's lamp and word, its facts, the host load, the supervisor, and the robots that work for the whole repository (setup).
function Booth({ head, repo, supervisor, host, profile, onProfile, openAgent, onRobot, onAction, loading, error }: { head: EngineHead | null; repo: CardAgent[]; supervisor: Supervisor | null; host: HostSample | null; profile: boolean; onProfile(open: boolean): void; openAgent?: (agentId: string) => void; onRobot(a: CardAgent, c: Crate | null): void; onAction?(action: EngineChipAction): void; loading: boolean; error: boolean }) {
  const { compact } = useUi();
  const t = useT();
  const tone: Tone = error ? "danger" : head?.tone ?? "muted";
  const word = error ? t("agents.booth.noRecords") : loading ? t("agents.booth.loading") : head?.word ?? t("agents.plate.idle");
  const facts = head?.facts.join(" · ") ?? "";
  const chips = boothChips(head);
  const repoRef = t("common.theRepository");
  return (
    <View accessibilityLabel={facts ? t("agents.booth.a11yFacts", { word, facts }) : t("agents.booth.a11y", { word })} style={{ marginHorizontal: compact ? space[3] : space[4], marginBottom: space[2], paddingVertical: compact ? space[1] : space[2], paddingHorizontal: space[3], borderRadius: radius.card, backgroundColor: F.panel, borderWidth: 1, borderColor: F.edge,
      flexDirection: "row", alignItems: "center", gap: space[3] }}>
      <Rivets />
      <View style={{ flex: 1, minWidth: 0, gap: optical, flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center", columnGap: space[3] }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] + optical }}>
          <Lamp color={toneColor(tone)} size={10} glow={tone !== "muted"} />
          <Text style={{ fontSize: type.caption.fontSize, fontWeight: "700", color: F.muted, letterSpacing: 1 }}>{t("agents.booth.engine")}</Text>
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "700", color: toneText(tone) }}>{word}</Text>
        </View>
        {chips.length ? <EngineChips chips={chips} label={facts} onAction={onAction} /> : null}
        <HostGauges host={host} row />
      </View>
      <HostGauges host={host} row={false} />
      {repo.length || supervisor ? (
        <View style={{ flexDirection: "row", gap: space[1] + optical }}>
          {supervisor ? <SupervisorRobot sup={supervisor} openAgent={openAgent} profile={profile} onProfile={onProfile} /> : null}
          {repo.map((a) => (
            <Press key={a.id} accessibilityRole="button" accessibilityLabel={t("agents.booth.repoRobotOpenA11y", { who: agentWho(a, repoRef), state: stateWord(a) })} title={agentWho(a, repoRef)} onPress={() => onRobot(a, null)} hover={false} {...(compact ? { style: reach(reachTo(BOOTH_ROBOT_H), 4) } : { hitSlop: 8 })}>
              <Robot provider={a.provider} role={a.role} state={a.status} h={BOOTH_ROBOT_H} phase={bobPhase(a.id)} />
            </Press>
          ))}
        </View>
      ) : null}
    </View>
  );
}

/* ---------- The floor: station rows crossed by item lanes ---------- */

/* eslint-disable apm/no-style-literal -- the drawn factory scene (floor, lanes, crates, robots): its shapes are sized to the drawing, not to the UI scale */
// Memoized: the footer's typing and the booth's profile sheet do not render every lane.
const Floor = memo(FloorView);
function FloorView({ g, data, issues, loading, tread, fresh, onRobot, onCrate, onShip }: { g: Geometry; data: LineData | null; issues?: ReadonlyMap<number, LaneIssue>; loading: boolean; tread: Animated.Value; fresh: Arrivals; onRobot(a: CardAgent, c: Crate | null): void; onCrate(c: Crate): void; onShip(item: ShipItem): void }) {
  const { reduceMotion } = useUi();
  const t = useT();
  const animates = shipAnimates({ reduceMotion });
  const crates = useMemo(() => data?.crates ?? [], [data]);
  // No lane folds: a lane with no agent states why it waits. The planned lanes wait in a collapsible area at the right end.
  const [plannedOpen, setPlannedOpen] = useKept("agents.planned", false);
  const groups = useMemo(() => laneGroups(crates, issues), [crates, issues]);
  const { lanes: shown, x, toggleX, width: contentW } = laneSlots(groups, g.laneW, plannedOpen);
  // A crate that just shipped keeps the lane it had until it lands in the bin, then the lane moves left and fades out. A crate that
  // just finished Plan, with the planned area collapsed, keeps its lane and moves to the planned toggle as it fades out. Reduced
  // motion: neither lane stays (`laneExit` is null).
  const key = `${g.laneW}/${g.fit}`;
  const [seen, setSeen] = useState({ data, key, x });
  const exits = new Map<number, number>();
  for (const c of crates) {
    const from = seen.x.get(c.issue);
    const kind = fresh.left.has(c.issue) ? "ship" : "planned";
    const canExit = from !== undefined && (kind === "ship" || fresh.planned.has(c.issue));
    const to = canExit ? laneExit(kind, from, { toggleX, open: plannedOpen, reduceMotion }) : null;
    if (to) exits.set(c.issue, to.x);
  }
  const leaving = crates.filter((c) => exits.has(c.issue));
  const leaveX = new Map(leaving.map((c) => [c.issue, seen.x.get(c.issue)!]));
  // The lanes that wrap and drop their crate: the belt crate of the same issue enters after them, and the lanes to their right
  // hold their glide until the drop is over.
  const handoff = new Set(leaving.filter((c) => wrapsOnShip(fresh.left.has(c.issue), animates)).map((c) => c.issue));
  const shipXs = leaving.filter((c) => handoff.has(c.issue)).map((c) => leaveX.get(c.issue)!);
  if (seen.data !== data || seen.key !== key) setSeen({ data, key, x: new Map([...x, ...leaveX]) });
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
            {[...shown, ...leaving].map((c) => (
              <Lane key={c.issue} g={g} crate={c} x={x.get(c.issue) ?? leaveX.get(c.issue) ?? null} exitX={exits.get(c.issue) ?? null} hold={exits.has(c.issue) || x.get(c.issue) === undefined ? 0 : shiftHoldMs(x.get(c.issue)!, shipXs)} tread={tread} fresh={fresh} animates={animates} onRobot={(a) => onRobot(a, c)} onCrate={() => onCrate(c)} />
            ))}
            {toggleX !== null ? <PlannedToggle g={g} x={toggleX} count={groups.planned.length} open={plannedOpen} onToggle={() => setPlannedOpen((o) => !o)} /> : null}
          </View>
        </ScrollView>
        <ShipBelt g={g} ships={ships} tread={tread} freshShips={fresh.ships} handoff={handoff} onShip={onShip} />
      </View>
      {!loading && data && !shown.length && toggleX === null ? (
        <Text style={{ position: "absolute", left: g.side, right: 0, top: bandTop(g, 0) + 32, textAlign: "center", fontSize: type.body.fontSize, color: F.muted }}>{t("agents.line.empty")}</Text>
      ) : null}
    </View>
  );
}

// The planned area at the right end of the strip: lanes of work that wait for dispatch. Collapsed, only this toggle shows, with
// the count; pressing it opens the planned lanes after it. It stands as tall as the head and is PLANNED_W wide, which is its
// touch target on a phone too. Dashed left edge: the area is a different kind of lane.
function PlannedToggle({ g, x, count, open, onToggle }: { g: Geometry; x: number; count: number; open: boolean; onToggle(): void }) {
  const t = useT();
  return (
    <View style={{ position: "absolute", left: x, top: 0, width: PLANNED_W, height: bandTop(g, STATIONS.length), borderLeftWidth: 1, borderStyle: "dashed", borderColor: F.steel }}>
      <Press accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={t(open ? "agents.planned.collapseA11y" : "agents.planned.expandA11y", { count })} onPress={onToggle} hover={false} dim={false}
        style={{ height: Math.max(g.headH, TARGET), alignItems: "center", justifyContent: "center", gap: 2 }}>
        <Icon name={open ? "ChevronsLeft" : "ChevronsRight"} size={12} color={F.muted} />
        <Text numberOfLines={1} style={{ fontSize: g.compact ? 9 : 10, fontWeight: "800", color: F.muted, fontVariant: TABULAR }}>{count}</Text>
      </Press>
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
  const t = useT();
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
        <Press accessibilityRole="button" accessibilityLabel={t(full ? "agents.station.shortenA11y" : "agents.station.expandA11y")} onPress={() => setFull((f) => !f)} hover={false} dim={false}
          style={{ height: g.headH + headReach, marginBottom: -headReach, zIndex: 1, justifyContent: "flex-end", paddingHorizontal: short ? 4 : space[2], paddingBottom: 3 + headReach }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 2 }}>
            <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 9, fontWeight: "800", color: F.muted, letterSpacing: 0.2 }}>{t(short ? "agents.station.colShort" : "agents.station.col")}</Text>
            <Icon name={short ? "ChevronsRight" : "ChevronsLeft"} size={10} color={F.muted} />
          </View>
        </Press>
      ) : (
        <View style={{ height: g.headH, justifyContent: "flex-end", paddingHorizontal: space[2], paddingBottom: 6 }}>
          <Text numberOfLines={1} style={{ fontSize: type.caption.fontSize, fontWeight: "800", color: F.muted, letterSpacing: 1 }}>{t("agents.station.col")}</Text>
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
        const stationName = t(STATION_LABEL[s]);
        return (
          <View key={s} accessibilityLabel={loading ? stationName : `${stationName}, ${st?.word ?? t("agents.station.noState")}${st?.slots ? `, ${st.slots}` : ""}`} style={{ height: g.bandH, paddingHorizontal: short ? 4 : space[2], paddingVertical: short ? 4 : space[2], justifyContent: "center", gap: short ? 3 : 4, borderTopWidth: 1, borderColor: F.edge }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: short ? 3 : 4 }}>
              <Lamp color={s === "merge" && tone === "ok" ? F.merge : toneColor(tone)} size={8} glow={tone !== "muted"} />
              <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: g.compact ? (short ? 9 : 10) : type.caption.fontSize, fontWeight: "800", color: s === "merge" ? F.merge : F.text, letterSpacing: g.compact ? 0 : 0.2 }}>{(short ? t(SHORT_LABEL[s]) : stationName).toUpperCase()}</Text>
              {short ? null : badge}
            </View>
            {short && !loading ? shortBadge : detail}
          </View>
        );
      })}
      <View
        accessibilityLabel={shipped === null ? t("agents.shipped.a11y") : t("agents.shipped.a11yCount", { count: shipped })}
        style={{
          height: g.binH, paddingHorizontal: short ? 4 : space[2],
          flexDirection: g.compact ? "column" : "row", alignItems: g.compact ? "flex-start" : "center", justifyContent: "center",
          gap: g.compact ? 1 : 6, borderTopWidth: 2, borderStyle: "dashed", borderColor: F.hazard, backgroundColor: F.belt,
        }}
      >
        <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: g.compact ? 9 : type.caption.fontSize, fontWeight: "800", color: F.text, letterSpacing: g.compact ? 0 : 0.5 }}>{t(short ? "agents.shipped.short" : "agents.shipped.full")}</Text>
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
// a shipped crate drops into the bin, then the lane moves left and fades out on the exit curve (`exitX`: where it ends), while the
// lanes to its right wait `hold` ms for the drop and then close the gap; a lane that finished Plan fades out at once, moving to the
// planned toggle.
function Lane({ g, crate: c, x, exitX, hold, tread, fresh, animates, onRobot, onCrate }: { g: Geometry; crate: Crate; x: number | null; exitX: number | null; hold: number; tread: Animated.Value; fresh: Arrivals; animates: boolean; onRobot(a: CardAgent): void; onCrate(): void }) {
  const { reduceMotion } = useUi();
  const t = useT();
  const noMove = reduced("translate", reduceMotion);
  const isNew = fresh.crates.has(c.issue);
  const leaving = exitX !== null;
  const wraps = wrapsOnShip(leaving && fresh.left.has(c.issue), animates);
  // A robot that left the crate stays on it until its fade-out ends; nothing leaves on the first render. Presence follows
  // the crate's whole crew: a robot that only moved into the +N chip is not drawn, and does not fade.
  const { shown: crew, gone } = usePresence(c.agents, (a) => a.id, false);
  const riders = drawnCrew(crew, visibleAgents(c.agents).shown);
  // The crate and its robots (the drawn ones, leaving included) are one group, centered in the row: the crate moves when
  // the first robot joins or the last one is gone. The marks of its own station stand with them (`laneTops`).
  const approval = approvalMark(c, t);
  const top = laneTops(g, c.station, riders.length > 0, laneDraw(c, c.station, riders.length)).crate;
  const ax = useAnimatedValue(x ?? 0);
  const y = useAnimatedValue(isNew && !noMove ? top - 24 : top);
  const opacity = useAnimatedValue(isNew ? 0 : 1);
  // The wrap: 0 open, 1 wrapped. A shipping crate wraps first, then drops into the ship belt.
  const wrap = useAnimatedValue(0);
  const lastTop = useRef(isNew ? top - 24 : top);

  useEffect(() => { if (isNew) springTo(opacity, 1, "glide"); }, [isNew, opacity]);
  // An exit that ends while the lane stays mounted (the planned area opened during a plan-done exit): the lane is shown again.
  const exiting = useRef(false);
  useEffect(() => {
    if (exitX === null && exiting.current) springTo(opacity, 1, "glide");
    exiting.current = exitX !== null;
  }, [exitX, opacity]);
  useEffect(() => {
    if (x === null) return;
    if (noMove) { ax.setValue(x); return; }
    if (!hold) { springTo(ax, x, "glide"); return; }
    const t = setTimeout(() => springTo(ax, x, "glide"), hold);
    return () => clearTimeout(t);
  }, [x, noMove, hold, ax]);
  const [arrived, setArrived] = useState(c.station);
  const rest = noMove ? c.station : arrived;
  const station = c.station;
  useEffect(() => {
    const from = lastTop.current;
    lastTop.current = top;
    // The exit: the lane fades and moves to `exitX`. A shipped lane exits after its drop, a lane that finished Plan at once.
    const out = () => { if (exitX !== null) { exitTo(opacity, 0, "glide"); exitTo(ax, exitX, "glide"); } };
    if (from === top) { out(); return; }
    if (noMove) { y.setValue(top); out(); return; }
    if (exitX !== null && !wraps) out();
    const drop = () => Animated.timing(y, { toValue: top, duration: dropMs(Math.abs(top - from) > g.bandH, wraps), easing: Easing.inOut(Easing.cubic), useNativeDriver })
      .start(({ finished }) => { if (finished) { setArrived(station); if (wraps) out(); } });
    // An interrupted wrap (a newer frame, an unmounted lane) never starts the drop.
    if (wraps) Animated.spring(wrap, { toValue: 1, ...spring("snap"), ...REST, useNativeDriver }).start(({ finished }) => { if (finished) drop(); });
    else drop();
  }, [top, station, exitX, wraps, noMove, g.bandH, y, ax, opacity, wrap]);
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
      <Press accessibilityRole="button" accessibilityLabel={[[`#${c.issue}`, c.title].filter(Boolean).join(" "), idleText(c), t("agents.lane.openTaskBrief")].filter(Boolean).join(". ")} onPress={onCrate} hover={false} dim={false}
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
      {rework && place.rework !== null ? <ReworkMark key="rework-mark" g={g} top={place.rework} text={t(rework.textKey)} /> : null}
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
      {place.card !== null && draw.mergeCard ? <MergeMark key="merge-progress" g={g} top={place.card} card={draw.mergeCard} /> : null}
      <CrateRider g={g} crate={c} y={y} wrap={wrap} riders={riders} gone={gone} floor={c.station === "shipped" ? 0 : bandTop(g, STATIONS.indexOf(c.station) + 1) - top - g.crateH} freshRobots={fresh.robots} onRobot={onRobot} onCrate={onCrate} />
    </Animated.View>
  );
}

// A station's stamp in a lane: a ring with a check (done, green) or a cross (failed, red), the PR it handled and how
// often the crate passed. A stamp just set pops in (`pop`): the hand-off from this station's role to the next.
function StampMark({ g, stamp: st, visits, top, fresh }: { g: Geometry; stamp: Stamp; visits: number; top: number; fresh: boolean }) {
  const { reduceMotion } = useUi();
  const t = useT();
  const grow = fresh && !reduced("scale", reduceMotion);
  const scale = useAnimatedValue(grow ? 0.4 : 1);
  const opacity = useAnimatedValue(fresh ? 0 : 1);
  useEffect(() => {
    if (!fresh) return;
    springTo(scale, 1, "pop");
    springTo(opacity, 1, "snap");
  }, [fresh, scale, opacity]);
  const style = stampStyle(st);
  const color = toneColor(style.tone);
  const size = g.stamp;
  const station = t(STATION_LABEL[st.station]);
  const label = t(style.labelKey);
  return (
    <Animated.View pointerEvents="none" accessibilityLabel={st.pr ? t("agents.stamp.a11yPr", { station, label, pr: st.pr }) : t("agents.stamp.a11y", { station, label })}
      style={{ position: "absolute", left: 0, width: g.laneW, top, alignItems: "center", gap: STAMP_GAP, opacity, transform: [{ scale }] }}>
      <View style={{ width: size, height: size, borderRadius: size / 2, borderWidth: 2, borderColor: color, backgroundColor: F.floor, alignItems: "center", justifyContent: "center" }}>
        <Icon name={style.icon} size={12} color={color} />
      </View>
      {st.pr ? <Text style={{ fontSize: 9, lineHeight: STAMP_PR, fontWeight: "700", color: F.muted, fontFamily: MONO, backgroundColor: F.floor, paddingHorizontal: 2 }}>{st.pr}</Text> : null}
      {visits > 1 ? <Chip text={chipText("×", visits)} box={chipBox({ x: (g.laneW - size) / 2, y: 0, w: size, h: size }, "right", STAMP_CHIP_DY)} /> : null}
    </Animated.View>
  );
}

// A recorded zero-reviewer plan for the crate's PR: the Review station was deliberately skipped. The pill sits where a
// review stamp would; the task brief carries the plan's full reason.
function SkipMark({ g, skip, top }: { g: Geometry; skip: NonNullable<Crate["reviewSkip"]>; top: number }) {
  const t = useT();
  return (
    <View pointerEvents="none" accessibilityLabel={t("agents.skip.a11y", { pr: skip.pr, reason: skip.reason })}
      style={{ position: "absolute", left: 0, width: g.laneW, top, alignItems: "center" }}>
      <View style={{ height: SKIP_H, justifyContent: "center", paddingHorizontal: 8, borderRadius: 8, borderWidth: 1, borderColor: F.muted, backgroundColor: F.floor }}>
        <Text style={{ fontSize: g.compact ? 9 : 10, lineHeight: TEXT_H, fontWeight: "800", color: F.muted, letterSpacing: 0.5 }}>{t("agents.skip.pill")}</Text>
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

// The loading mark at the foot of the lane: the crate's PR has an active merge attempt or a place in the merge queue.
// `Merging` while it merges, `Queued` while it waits its turn; the first crate of the queue (merging now, or next to merge)
// is the strong mark, filled in the merge purple. A crate at Merge that is in no queue and merges nothing shows none.
function MergeMark({ g, top, card }: { g: Geometry; top: number; card: NonNullable<LaneDraw["mergeCard"]> }) {
  const { reduceMotion } = useUi();
  const t = useT();
  const ink = card.strong ? F.mergeInk : F.merge;
  const place = card.place !== null ? t("agents.merge.place", { place: card.place }) : "";
  return (
    <View pointerEvents="none" accessibilityLabel={t(card.now ? "agents.merge.inProgressA11y" : "agents.merge.queuedA11y", { place })}
      style={{ position: "absolute", left: 0, width: g.laneW, top, alignItems: "center" }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 6, height: CARD_H, borderRadius: 10, borderWidth: 1, borderColor: F.merge, backgroundColor: card.strong ? F.merge : F.floor }}>
        {reduceMotion ? <Icon name="LoaderCircle" size={11} color={ink} /> : <ActivityIndicator size="small" color={ink} style={{ transform: [{ scale: 0.6 }], width: 11, height: 11 }} />}
        <Text numberOfLines={1} style={{ fontSize: g.compact ? 9 : 10, fontWeight: "800", color: ink }}>{t(card.now ? "agents.merge.merging" : "agents.merge.queued")}</Text>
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
  const t = useT();
  const { hidden } = visibleAgents(c.agents);
  const label = [`#${c.issue} ${c.title}`, t("agents.crate.atStation", { station: c.station }), ...(c.prs.length ? [`PR ${c.prs.join(", ")}`] : []), ...c.agents.map((a) => `${agentWho(a, `#${c.issue}`)}, ${stateWord(a)}`),
    ...(holdsForYou(c) ? [t("agents.crate.waitsOnYou")] : []), ...(c.paused ? [t("agents.crate.waitingForQuota")] : [])].join("; ");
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
        {riders.map((e, n) => <Rider key={e.key} agent={e.item} h={riderH} phase={phase} paused={!!c.paused} fresh={freshRobots.has(`${c.issue}/${e.key}`)} leaving={e.leaving} onGone={() => gone(e.key)} overlap={n > 0} onOpen={() => onRobot(e.item)} label={t("agents.booth.repoRobotOpenA11y", { who: agentWho(e.item, `#${c.issue}`), state: stateWord(e.item) })} />)}
      </View>
      <Press accessibilityRole="button" accessibilityLabel={t("agents.crate.openA11y", { label })} title={`#${c.issue} ${c.title}`} onPress={onCrate} hover={false}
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
      {c.station === "merge" && c.queue?.position != null ? <Chip text={chipText("#", c.queue.position)} box={chipBox(anchor, "left", dy.queue)} scale={chipScale} /> : null}
      {c.paused ? <Chip icon="Hourglass" tone={F.warn} box={chipBox(anchor, "left", dy.hourglass)} scale={chipScale} /> : null}
    </View>
  );
  return (
    <Animated.View style={{ position: "absolute", left: (g.laneW - g.crateW) / 2, top: -riderH, transform: [{ translateY: y }] }}>
      {body}
    </Animated.View>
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
  const t = useT();
  return (
    <View pointerEvents="none" style={{ position: "absolute", left: 0, width: g.laneW, top, alignItems: "center" }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 6, height: HOLD_H, borderRadius: 3, backgroundColor: F.hazard }}>
        <Icon name="Hand" size={11} color={F.floor} />
        <Text style={{ fontSize: 11, fontWeight: "800", color: F.floor }}>{t("agents.holdTag")}</Text>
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

// A robot that just stepped onto the crate drops onto it; one already there stays in place (and shows its state's motion); one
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
        <Robot provider={agent.provider} role={agent.role} state={agent.status} paused={paused} h={h} phase={phase} />
      </Press>
    </Animated.View>
  );
}

/* eslint-enable apm/no-style-literal */

/* ---------- The footer ---------- */

// The footer under the line: Issue history, the one way to read the past. A typed issue number opens the task brief of
// that issue (the same brief and the same `apm.line.brief` read as a crate of the issue), also for an issue that left
// the line long ago. A number that is not a positive issue number shows an error and reads nothing.
function HistoryFooter({ onIssue }: { onIssue(issue: number): void }) {
  const { compact } = useUi();
  const t = useT();
  const [draft, setDraft] = useState("");
  const [invalid, setInvalid] = useState(false);
  const submit = () => {
    const n = parseIssueInput(draft);
    setInvalid(n === null);
    if (n !== null) onIssue(n);
  };
  return (
    <View style={{ borderTopWidth: 1, borderColor: F.edge, backgroundColor: F.panel, paddingHorizontal: compact ? space[3] : space[4], paddingVertical: space[2], gap: space[1] }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Icon name="History" size={14} color={F.muted} />
        <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.caption.fontSize, fontWeight: "800", color: F.muted, letterSpacing: 1 }}>{t("agents.history.heading")}</Text>
        <View style={{ width: compact ? undefined : 160, flex: compact ? 1 : undefined, minWidth: 0 }}>
          <SettingInput value={draft} onChangeText={(v) => { setDraft(v); if (invalid) setInvalid(false); }} placeholder={t("agents.history.placeholder")} label={t("agents.history.inputA11y")} invalid={invalid} mono
            keyboardType="numeric" returnKeyType="go" onSubmitEditing={submit} />
        </View>
        <Btn kind="secondary" label={t("common.open")} icon="ArrowRight" a11y={t("agents.history.openA11y")} onPress={submit} />
      </View>
      {invalid ? <Text accessibilityLiveRegion="polite" style={{ fontSize: type.meta.fontSize, color: F.danger }}>{t("agents.history.invalid")}</Text> : null}
    </View>
  );
}
