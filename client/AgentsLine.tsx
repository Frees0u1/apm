// The Agents tab as a production line (docs/design.md section 10): every work item is a crate riding one conveyor
// through the stations plan, implement, verify, review and merge, the robot of each agent working on it stands on the
// crate, and the engine runs the line from the control booth. Live and replay are one view: the console at the bottom
// scrubs the line's run history and its right end is now. One theme of its own (the factory floor), not the host's.
// Display only: it takes the line as props; agents-line.ts computes every place, so this file only draws and animates.
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Animated, Easing, Platform, Text, View } from "react-native";
import { AGENT_COLORS, agentWho, ROLE_ICON, stateWord, visibleAgents, type CardAgent } from "../shared/agents";
import { AgentProfile, AgentsSheet, Face, providerRadius } from "./Agents";
import {
  eventAt, lineGeometry, placeCrates, route, slotAt, STATION_LABEL, trackStops,
  type Bay, type Crate, type EngineHead, type Geometry, type LineData, type Place, type ReplayEvent, type StationState, type Tone,
} from "./agents-line";
import { Banner, Btn, IconButton, MONO, Press, TABULAR, UiContext, useUi, type C } from "./kit";
import { exitTo, reduced, spring, springTo, useAnimatedValue, useCountPop, useEnter, useMeter } from "./motion";
import { radius, space, type } from "./tokens";

export type ReplayProps = {
  range: string; events: ReplayEvent[]; now: number; at: number; playing: boolean; speed: number;
  onScrub(at: number): void; onPlay(): void; onSpeed(): void; onNext(): void; onNow(): void; onRange(): void;
};

// The factory floor: dark steel, a hazard yellow for what needs you, kraft crates. The kit's tokens take the nearest
// part, so buttons, banners and the profile sheet are drawn in the same theme.
export const FACTORY = {
  floor: "#14161a", panel: "#1e2126", plate: "#2a2f36", edge: "#3a4049", text: "#eceef1", muted: "#9aa1ab",
  belt: "#0b0c0e", tread: "#2e333a", roller: "#4a5059", steel: "#6b727c",
  hazard: "#f2b705", ok: "#3ddc84", warn: "#ffb020", danger: "#ff5a4f",
  crate: "#b8854e", crateEdge: "#8c6238", crateInk: "#2a1d10", sticker: "#efe6d2", visor: "#0e1114",
};
const F = FACTORY;
const FACTORY_C: C = {
  surface0: F.floor, surface1: F.panel, surface2: F.plate, border: F.edge, foreground: F.text, foregroundMuted: F.muted,
  accent: F.hazard, accentForeground: F.floor, statusSuccess: F.ok, statusWarning: F.warn, statusDanger: F.danger,
};
const toneColor = (t: Tone) => (t === "ok" ? F.ok : t === "warn" ? F.warn : t === "danger" ? F.danger : F.steel);
const useNativeDriver = Platform.OS !== "web";
const TREAD = 12; // px between two treads of the belt

export function AgentsLine(p: { data: LineData | null; loading: boolean; error: string | null; onRetry(): void; fresh: { crates: ReadonlySet<number>; robots: ReadonlySet<string> }; replay: ReplayProps }) {
  const ui = useUi();
  const factory = useMemo(() => ({ ...ui, c: FACTORY_C, base: FACTORY_C }), [ui]);
  return (
    <UiContext.Provider value={factory}>
      <Line {...p} />
    </UiContext.Provider>
  );
}

function Line(p: { data: LineData | null; loading: boolean; error: string | null; onRetry(): void; fresh: { crates: ReadonlySet<number>; robots: ReadonlySet<string> }; replay: ReplayProps }) {
  const { compact, reduceMotion } = useUi();
  const [width, setWidth] = useState(0);
  const live = p.replay.at >= p.replay.now;
  const atEvent = p.replay.events[eventAt(p.replay.events, p.replay.at)];
  const running = !!p.data?.engine.running && !p.loading;
  // The one ambient loop of the tab: the belt's treads run while the engine runs, and stand still when it pauses.
  const tread = useAnimatedValue(0);
  useEffect(() => {
    if (!running || reduced("translate", reduceMotion)) { tread.stopAnimation(); return; }
    const loop = Animated.loop(Animated.timing(tread, { toValue: 1, duration: 700, easing: Easing.linear, useNativeDriver }));
    loop.start();
    return () => loop.stop();
  }, [running, reduceMotion, tread]);
  const side = compact ? 0 : space[4];
  const g = useMemo(() => (width ? lineGeometry(compact, width - 2 * side) : null), [compact, width, side]);
  return (
    <View style={{ flex: 1, backgroundColor: F.floor }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], paddingHorizontal: space[4], paddingTop: space[3], paddingBottom: space[2], minHeight: 44 }}>
        <Text accessibilityRole="header" style={{ fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: "700", color: F.text }}>Agents</Text>
        <View style={{ flex: 1 }} />
        {live ? <ModeTag lamp={F.ok} label="Live" />
          : <ModeTag lamp={F.hazard} label={`Replay · ${atEvent?.clock ?? "start"}`} onNow={p.replay.onNow} />}
      </View>
      <Booth head={p.data?.engine ?? null} repo={p.data?.repo ?? []} loading={p.loading} error={!!p.error} />
      {p.error ? <View style={{ paddingHorizontal: space[4], paddingBottom: space[2] }}><Banner text="Couldn't read the engine's records" detail={p.error} onRetry={p.onRetry} /></View> : null}
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingTop: space[2], paddingBottom: space[4] }}>
        <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{ paddingHorizontal: side }}>
          {g ? <Floor g={g} data={p.data} loading={p.loading} tread={tread} fresh={p.fresh} /> : null}
          {g && !compact ? <Log events={p.replay.events} at={p.replay.at} /> : null}
        </View>
      </ScrollView>
      <ReplayBar {...p.replay} />
    </View>
  );
}

// Live, or the replayed time; in replay it is also the way back to now (the phone has no Now button).
function ModeTag({ lamp, label, onNow }: { lamp: string; label: string; onNow?(): void }) {
  const { touch } = useUi();
  const body = (
    <>
      <Lamp color={lamp} size={8} glow />
      <Text style={{ fontSize: type.meta.fontSize, fontWeight: "700", color: F.text, fontVariant: TABULAR, letterSpacing: 0.5 }}>{label}</Text>
      {onNow ? <Icon name="X" size={12} color={F.muted} /> : null}
    </>
  );
  const look = { height: touch ? 32 : 24, flexDirection: "row" as const, alignItems: "center" as const, gap: 6, paddingHorizontal: space[2], borderRadius: radius.control, borderWidth: 1, borderColor: F.edge, backgroundColor: F.panel };
  if (!onNow) return <View style={look}>{body}</View>;
  return <Press accessibilityRole="button" accessibilityLabel={`${label}. Back to now`} onPress={onNow} hitSlop={6} style={look}>{body}</Press>;
}

// An indicator lamp. `glow` lights it (a soft halo); unlit lamps are flat.
function Lamp({ color, size, glow = false }: { color: string; size: number; glow?: boolean }) {
  return <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color, boxShadow: glow ? `0 0 ${size}px ${color}` : undefined }} />;
}

// Four rivets in the corners of a steel panel.
function Rivets() {
  return (
    <>
      {[[4, 4], [4, null], [null, 4], [null, null]].map(([l, t], n) => (
        <View key={n} pointerEvents="none" style={{ position: "absolute", width: 4, height: 4, borderRadius: 2, backgroundColor: F.edge,
          ...(l === null ? { right: 4 } : { left: l }), ...(t === null ? { bottom: 4 } : { top: t }) }} />
      ))}
    </>
  );
}

// The control booth: the engine's lamp and word, its facts, and the robots that work for the whole repository (setup).
function Booth({ head, repo, loading, error }: { head: EngineHead | null; repo: CardAgent[]; loading: boolean; error: boolean }) {
  const { compact } = useUi();
  const [open, setOpen] = useState<CardAgent | null>(null);
  const tone: Tone = error ? "danger" : head?.tone ?? "muted";
  const word = error ? "No records" : loading ? "Starting" : head?.word ?? "Idle";
  const facts = head?.facts.join(" · ") ?? "";
  return (
    <View style={{ marginHorizontal: space[4], marginBottom: space[2], paddingVertical: space[2], paddingHorizontal: space[3], borderRadius: radius.card, backgroundColor: F.panel, borderWidth: 1, borderColor: F.edge,
      flexDirection: "row", alignItems: "center", gap: space[3] }}>
      <Rivets />
      <View style={{ flex: 1, minWidth: 0, gap: 2, flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center", columnGap: space[3] }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Lamp color={toneColor(tone)} size={10} glow={tone !== "muted"} />
          <Text style={{ fontSize: type.caption.fontSize, fontWeight: "700", color: F.muted, letterSpacing: 1 }}>ENGINE</Text>
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "700", color: toneColor(tone) }}>{word}</Text>
        </View>
        {facts ? <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: F.muted, fontFamily: MONO }}>{facts}</Text> : null}
      </View>
      {repo.length ? (
        <View style={{ flexDirection: "row", gap: 6 }}>
          {repo.map((a) => (
            <Press key={a.id} accessibilityRole="button" accessibilityLabel={`${agentWho(a, "the repository")}, ${stateWord(a)}. Open`} title={agentWho(a, "the repository")} onPress={() => setOpen(a)} hover={false} hitSlop={8}>
              <Robot agent={a} size={22} />
            </Press>
          ))}
        </View>
      ) : null}
      {open ? <AgentProfile agent={open} refText="the repository" onOpen={null} onClose={() => setOpen(null)} /> : null}
    </View>
  );
}

/* ---------- The floor: bays, belt, crates, bin ---------- */

type Open = { kind: "profile"; agent: CardAgent; ref: string } | { kind: "list"; crate: Crate } | null;

function Floor({ g, data, loading, tread, fresh }: { g: Geometry; data: LineData | null; loading: boolean; tread: Animated.Value; fresh: { crates: ReadonlySet<number>; robots: ReadonlySet<string> } }) {
  const [open, setOpen] = useState<Open>(null);
  const crates = useMemo(() => data?.crates ?? [], [data]);
  const { places, piles } = useMemo(() => placeCrates(g, crates), [g, crates]);
  const stations = new Map((data?.stations ?? []).map((s) => [s.station, s]));
  const onLine = crates.filter((c) => c.station !== "shipped").length;
  return (
    <View style={{ width: g.width, height: g.height }} aria-busy={loading}>
      {g.bays.map((b, i) => <BayFrame key={b.station} g={g} bay={b} state={stations.get(b.station) ?? null} loading={loading} tread={tread} last={i === g.bays.length - 1} />)}
      <Bin g={g} count={data && !loading ? data.shipped : null} />
      {!loading && data && !onLine ? (
        <Text style={{ position: "absolute", left: g.bays[0].x, width: g.bays[0].w, top: g.bays[0].y + g.bays[0].plateH + 20, textAlign: "center", fontSize: type.body.fontSize, color: F.muted }}>No work on the line</Text>
      ) : null}
      {crates.map((c) => {
        const place = places.get(c.issue);
        return place ? <CrateOnLine key={c.issue} g={g} crate={c} place={place} fresh={fresh.crates.has(c.issue)} freshRobots={fresh.robots}
          onOpen={() => setOpen(c.agents.length === 1 ? { kind: "profile", agent: c.agents[0], ref: `#${c.issue}` } : { kind: "list", crate: c })} /> : null;
      })}
      {piles.map((pl) => <Pile key={pl.station} g={g} x={pl.x} y={pl.y} count={pl.count} station={pl.station} />)}
      {open?.kind === "profile" ? <AgentProfile agent={open.agent} refText={open.ref} onOpen={null} onClose={() => setOpen(null)} /> : null}
      {open?.kind === "list" ? (
        <AgentsSheet title={`#${open.crate.issue} ${open.crate.title}`} list={open.crate.agents} refText={`#${open.crate.issue}`} open onClose={() => setOpen(null)}
          onProfile={(a) => setOpen({ kind: "profile", agent: a, ref: `#${open.crate.issue}` })} />
      ) : null}
    </View>
  );
}

// One station: its plate (lamp, name, the engine's word, slots), the floor above the belt, and the belt itself. On the
// phone a chute leads from the bay's exit end down to the next bay.
function BayFrame({ g, bay: b, state, loading, tread, last }: { g: Geometry; bay: Bay; state: StationState | null; loading: boolean; tread: Animated.Value; last: boolean }) {
  const tone = state?.tone ?? "muted";
  const top = b.y + b.plateH + b.zoneH - g.belt;
  const exit = slotAt(g, b, 0).x;
  return (
    <>
      <View style={{ position: "absolute", left: b.x, top: b.y, width: b.w, height: b.plateH + b.zoneH, borderRadius: radius.card, backgroundColor: F.panel, borderWidth: 1, borderColor: F.edge, overflow: "hidden" }}>
        <View style={{ height: b.plateH, flexDirection: g.compact ? "row" : "column", justifyContent: g.compact ? "flex-start" : "center", alignItems: g.compact ? "center" : "stretch",
          gap: g.compact ? 6 : 2, paddingHorizontal: space[2], backgroundColor: F.plate, borderBottomWidth: 1, borderColor: F.edge }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Lamp color={toneColor(tone)} size={8} glow={tone !== "muted"} />
            <Text style={{ fontSize: type.caption.fontSize, fontWeight: "800", color: F.text, letterSpacing: 1 }}>{STATION_LABEL[b.station].toUpperCase()}</Text>
            <Icon name={b.dir === 1 ? "ArrowRight" : "ArrowLeft"} size={11} color={F.steel} />
          </View>
          <View style={{ flex: g.compact ? 1 : undefined, flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
            {loading ? <View style={{ width: 64, height: 8, borderRadius: 2, backgroundColor: F.edge }} />
              : <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.caption.fontSize, fontWeight: "600", color: tone === "muted" ? F.muted : toneColor(tone) }}>{state?.word ?? "—"}</Text>}
            <View style={{ flex: 1 }} />
            {state?.slots && !loading ? <Text style={{ fontSize: type.caption.fontSize, color: F.muted, fontFamily: MONO }}>{state.slots}</Text> : null}
          </View>
        </View>
        <Hazard w={b.w} />
      </View>
      <Belt g={g} x={b.x + 4} y={top} w={b.w - 8} dir={b.dir} tread={tread} />
      {g.compact && !last ? (
        <View pointerEvents="none" style={{ position: "absolute", left: exit, top: b.y + b.plateH + b.zoneH, width: g.crateW, height: g.chute, alignItems: "center", justifyContent: "center",
          borderLeftWidth: 2, borderRightWidth: 2, borderColor: F.roller }}>
          <Icon name="ChevronsDown" size={12} color={F.steel} />
        </View>
      ) : null}
    </>
  );
}

// A hazard stripe under the plate: yellow and black, the edge of the work area.
function Hazard({ w }: { w: number }) {
  return (
    <View style={{ height: 4, overflow: "hidden", flexDirection: "row", backgroundColor: F.belt }}>
      {Array.from({ length: Math.ceil(w / 12) + 1 }, (_, n) => (
        <View key={n} style={{ width: 6, height: 12, marginTop: -4, marginRight: 6, backgroundColor: F.hazard, opacity: 0.85, transform: [{ skewX: "-40deg" }] }} />
      ))}
    </View>
  );
}

// The belt: rollers at both ends and treads that run in the bay's direction while the engine runs.
function Belt({ g, x, y, w, dir, tread }: { g: Geometry; x: number; y: number; w: number; dir: 1 | -1; tread: Animated.Value }) {
  const shift = tread.interpolate({ inputRange: [0, 1], outputRange: [0, dir * TREAD] });
  return (
    <View pointerEvents="none" style={{ position: "absolute", left: x, top: y, width: w, height: g.belt, borderRadius: g.belt / 2, backgroundColor: F.belt, overflow: "hidden" }}>
      <Animated.View style={{ position: "absolute", left: -TREAD, top: 2, bottom: 2, flexDirection: "row", transform: [{ translateX: shift }] }}>
        {Array.from({ length: Math.ceil(w / TREAD) + 2 }, (_, n) => <View key={n} style={{ width: 2, marginRight: TREAD - 2, backgroundColor: F.tread }} />)}
      </Animated.View>
      {[0, w - g.belt].map((left) => <View key={left} style={{ position: "absolute", left, top: 0, width: g.belt, height: g.belt, borderRadius: g.belt / 2, backgroundColor: F.roller, borderWidth: 2, borderColor: F.belt }} />)}
    </View>
  );
}

// The Shipped bin at the end of the line, with the count of merged items; the count pops when a crate lands.
function Bin({ g, count }: { g: Geometry; count: number | null }) {
  const { reduceMotion } = useUi();
  const pop = useCountPop(count ?? 0, reduceMotion);
  const b = g.bin;
  const merge = g.bays[g.bays.length - 1];
  return (
    <View accessibilityLabel={count === null ? "Shipped" : `Shipped: ${count}`} style={{ position: "absolute", left: b.x, top: merge.y, width: b.w, height: merge.plateH + merge.zoneH, borderRadius: radius.card, backgroundColor: F.panel, borderWidth: 1, borderColor: F.edge, overflow: "hidden" }}>
      <View style={{ height: merge.plateH, alignItems: "center", justifyContent: "center", backgroundColor: F.plate, borderBottomWidth: 1, borderColor: F.edge }}>
        <Text style={{ fontSize: type.caption.fontSize, fontWeight: "800", color: F.text, letterSpacing: 1 }}>SHIPPED</Text>
      </View>
      <Hazard w={b.w} />
      <View style={{ position: "absolute", left: 6, right: 6, bottom: 4, height: g.crateH + 8, borderLeftWidth: 3, borderRightWidth: 3, borderBottomWidth: 3, borderColor: F.roller, borderBottomLeftRadius: 4, borderBottomRightRadius: 4 }} />
      <View style={{ flex: 1, alignItems: "center", justifyContent: "flex-start", paddingTop: g.compact ? 6 : 14 }}>
        {count === null ? null : <Animated.Text style={{ fontSize: g.compact ? 20 : 28, fontWeight: "800", color: F.ok, fontFamily: MONO, ...pop }}>{count}</Animated.Text>}
      </View>
    </View>
  );
}

// The crates a bay cannot show side by side, stacked, with their count stencilled on the front.
function Pile({ g, x, y, count, station }: { g: Geometry; x: number; y: number; count: number; station: string }) {
  return (
    <View accessibilityLabel={`${count} more at ${station}`} style={{ position: "absolute", left: x, top: y, zIndex: 1, width: g.crateW, height: g.crateH }}>
      <View style={{ position: "absolute", left: 4, top: -6, width: g.crateW, height: g.crateH, borderRadius: 3, backgroundColor: F.crateEdge }} />
      <View style={{ position: "absolute", left: 2, top: -3, width: g.crateW, height: g.crateH, borderRadius: 3, backgroundColor: F.crateEdge, borderWidth: 1, borderColor: F.crate }} />
      <CrateBox g={g} label={`+${count}`} sub="more" />
    </View>
  );
}

/* ---------- A crate and its robots ---------- */

// A crate rides to its place: along its row, through the turn and the chute to another row, into the bin. Moves are
// springs (`flow`) on translate only, interruptible: a new place starts from wherever the crate is. A new crate drops
// onto its bay; a crate that goes into a pile or the bin fades once it is there; one that comes out of a pile fades in.
function CrateOnLine(p: { g: Geometry; crate: Crate; place: Place; fresh: boolean; freshRobots: ReadonlySet<string>; onOpen(): void }) {
  const { g, crate: c, place } = p;
  const { reduceMotion } = useUi();
  const noMove = reduced("translate", reduceMotion);
  const drop = p.fresh && !noMove ? 24 : 0;
  const x = useAnimatedValue(place.x);
  const y = useAnimatedValue(place.y - drop);
  const opacity = useAnimatedValue(p.fresh || !place.shown ? 0 : 1);
  const was = useRef({ station: c.station, x: place.x, y: place.y - drop, shown: place.shown && !p.fresh });
  // A crate on its way rides above the others, so it passes over the crates it overtakes instead of behind them.
  const [seen, setSeen] = useState({ x: place.x, y: place.y });
  const [moving, setMoving] = useState(false);
  if (seen.x !== place.x || seen.y !== place.y) {
    setSeen({ x: place.x, y: place.y });
    if (!noMove) setMoving(true);
  }
  useEffect(() => {
    const from = was.current;
    was.current = { station: c.station, x: place.x, y: place.y, shown: place.shown };
    if (from.x === place.x && from.y === place.y && from.shown === place.shown) return;
    const fade = (to: number) => (to ? springTo(opacity, 1, "glide") : exitTo(opacity, 0, "glide"));
    if (place.shown && !from.shown) fade(1);
    if (noMove) {
      x.setValue(place.x);
      y.setValue(place.y);
      if (!place.shown && from.shown) fade(0);
      return;
    }
    // The trip starts where the crate is now: a move that interrupts another one does not jump back to its last place.
    let at = { x: from.x, y: from.y };
    x.stopAnimation((v) => { at = { ...at, x: v }; });
    y.stopAnimation((v) => { at = { ...at, y: v }; });
    const steps = from.station === "shipped" ? [{ x: place.x, y: place.y }] : route(g, { station: from.station, ...at }, { station: c.station, x: place.x, y: place.y });
    // One slide along a row is `flow`. A trip through the chute has up to three legs, each `glide`, so the whole trip
    // lands in about 1.5 s; a new crate's short drop is `glide` too. A leg ends once it is within half a pixel, not
    // at Animated's default rest (0.001 px), which would hold the next leg back long after the crate looks still.
    const feel = steps.length === 1 && from.y === place.y ? "flow" : "glide";
    const rest = { restDisplacementThreshold: 0.5, restSpeedThreshold: 0.5 };
    const leg = (to: { x: number; y: number }) => Animated.parallel([
      Animated.spring(x, { toValue: to.x, ...spring(feel), ...rest, useNativeDriver }),
      Animated.spring(y, { toValue: to.y, ...spring(feel), ...rest, useNativeDriver }),
    ]);
    Animated.sequence(steps.map(leg)).start(({ finished }) => {
      if (!finished) return; // a newer move took over
      setMoving(false);
      if (!place.shown && from.shown) fade(0);
    });
  }, [g, c.station, place.x, place.y, place.shown, noMove, x, y, opacity]);
  useEffect(() => () => { x.stopAnimation(); y.stopAnimation(); opacity.stopAnimation(); }, [x, y, opacity]);

  const { shown: riders, hidden } = visibleAgents(c.agents);
  const label = [`#${c.issue} ${c.title}`, ...(c.prs.length ? [`PR ${c.prs.join(", ")}`] : []), ...c.agents.map((a) => `${agentWho(a, `#${c.issue}`)}, ${stateWord(a)}`),
    ...(c.waitsOnYou ? ["waits on you"] : []), ...(c.paused ? ["waiting for quota"] : [])].join("; ");
  const riderH = Math.round(12 + 1.18 * g.robot);
  const body = (
    <View style={{ width: g.crateW, height: riderH + g.crateH }}>
      <View style={{ height: riderH, flexDirection: "row", alignItems: "flex-end", justifyContent: "center" }}>
        {riders.map((a, n) => <Rider key={a.id} agent={a} size={g.robot} paused={!!c.paused} fresh={p.freshRobots.has(`${c.issue}/${a.id}`)} overlap={n > 0} />)}
        {c.waitsOnYou && !riders.length ? <HoldTag /> : null}
      </View>
      <CrateBox g={g} label={`#${c.issue}`} sub={c.prs.length ? `${c.prs[c.prs.length - 1]}${c.prs.length > 1 ? ` +${c.prs.length - 1}` : ""}` : null} />
      {hidden.length ? <Chip text={`+${hidden.length}`} style={{ position: "absolute", right: -6, top: riderH - 10 }} /> : null}
      {c.paused ? <View style={{ position: "absolute", left: -6, top: riderH - 10, width: 18, height: 18, borderRadius: 9, backgroundColor: F.panel, borderWidth: 1, borderColor: F.warn, alignItems: "center", justifyContent: "center" }}>
        <Icon name="Hourglass" size={10} color={F.warn} />
      </View> : null}
      {c.waitsOnYou && riders.length ? <View style={{ position: "absolute", left: -4, top: riderH - 8 }}><HoldTag small /></View> : null}
    </View>
  );
  return (
    <Animated.View pointerEvents={place.shown ? "auto" : "none"} style={{ position: "absolute", left: 0, top: -riderH, zIndex: moving ? 2 : 1, opacity, transform: [{ translateX: x }, { translateY: y }] }}>
      {c.agents.length ? (
        <Press accessibilityRole="button" accessibilityLabel={`${label}. Open`} title={`#${c.issue} ${c.title}`} onPress={p.onOpen} hover={false}>{body}</Press>
      ) : <View accessibilityLabel={label}>{body}</View>}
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
          {sub === "more" ? null : <Icon name="GitPullRequest" size={8} color={F.crateInk} />}
          <Text style={{ fontSize: 9, lineHeight: 11, fontWeight: "700", color: F.crateInk, fontFamily: MONO, fontVariant: TABULAR }}>{sub}</Text>
        </View>
      ) : null}
    </View>
  );
}

// The tag hung on a crate held for the maintainer (an approval waits on you).
function HoldTag({ small = false }: { small?: boolean }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: small ? 4 : 6, height: small ? 16 : 20, marginBottom: small ? 0 : 4, borderRadius: 3, backgroundColor: F.hazard }}>
      <Icon name="Hand" size={small ? 9 : 11} color={F.floor} />
      <Text style={{ fontSize: small ? 9 : 11, fontWeight: "800", color: F.floor }}>You</Text>
    </View>
  );
}

function Chip({ text, style }: { text: string; style: object }) {
  return (
    <View style={{ height: 18, minWidth: 18, paddingHorizontal: 4, borderRadius: 9, backgroundColor: F.plate, borderWidth: 1, borderColor: F.edge, alignItems: "center", justifyContent: "center", ...style }}>
      <Text style={{ fontSize: 10, fontWeight: "700", color: F.text, fontVariant: TABULAR }}>{text}</Text>
    </View>
  );
}

// A robot that just stepped onto the crate rises onto it (`glide`); one already there stands still.
function Rider({ agent, size, paused, fresh, overlap }: { agent: CardAgent; size: number; paused: boolean; fresh: boolean; overlap: boolean }) {
  const { reduceMotion } = useUi();
  const e = useEnter(true, { appear: fresh, reduceMotion, distance: 10 });
  return (
    <Animated.View style={[e.style, { marginLeft: overlap ? -6 : 0 }]}>
      <View style={{ opacity: paused && agent.status !== "attention" ? 0.55 : 1 }}><Robot agent={agent} size={size} /></View>
    </Animated.View>
  );
}

// The agent as a robot: an antenna whose lamp says its state (green running, amber asking, dark idle), a head in its
// provider's shape and color with a dark visor and the provider's face glowing in it, bolts for ears, and a body with
// its role's icon. `size` is the head's width.
function Robot({ agent: a, size: s }: { agent: CardAgent; size: number }) {
  const fill = AGENT_COLORS[a.provider][a.role];
  const headH = Math.round(0.78 * s);
  const visorH = Math.round(0.62 * headH);
  const visorW = Math.round(0.78 * s);
  const bodyH = Math.round(0.4 * s);
  const lamp = a.status === "running" ? F.ok : a.status === "attention" ? F.warn : F.roller;
  return (
    <View style={{ width: s + 6, alignItems: "center" }}>
      <View style={{ alignItems: "center" }}>
        {a.status === "attention" ? <View style={{ position: "absolute", top: -4, width: 14, height: 14, borderRadius: 7, borderWidth: 2, borderColor: F.warn, opacity: 0.6 }} /> : null}
        <Lamp color={lamp} size={6} glow={a.status !== "idle"} />
        <View style={{ width: 2, height: 4, backgroundColor: F.steel }} />
      </View>
      <View style={{ width: s, height: headH }}>
        {[-3, s - 2].map((left) => <View key={left} style={{ position: "absolute", left, top: headH * 0.35, width: 5, height: 5, borderRadius: 2.5, backgroundColor: F.steel, borderWidth: 1, borderColor: F.belt }} />)}
        <View style={{ width: s, height: headH, backgroundColor: fill, borderWidth: 1, borderColor: "rgba(0,0,0,0.35)", alignItems: "center", justifyContent: "center", ...providerRadius(a.provider, headH) }}>
          <View style={{ width: visorW, height: visorH, borderRadius: visorH * 0.35, backgroundColor: F.visor, alignItems: "center", overflow: "hidden" }}>
            <View style={{ width: visorH, height: visorH }}><Face provider={a.provider} size={visorH} fill={F.visor} /></View>
          </View>
        </View>
      </View>
      <View style={{ width: Math.round(0.3 * s), height: 2, backgroundColor: F.steel }} />
      <View style={{ width: Math.round(0.64 * s), height: bodyH, borderRadius: 3, backgroundColor: fill, borderWidth: 1, borderColor: "rgba(0,0,0,0.35)", alignItems: "center", justifyContent: "center" }}>
        <Icon name={ROLE_ICON[a.role]} size={Math.max(8, Math.round(0.32 * s))} color="#fff" />
      </View>
    </View>
  );
}

/* ---------- The log (wide) and the replay console ---------- */

// Wide only: the last events up to the shown time, newest first, the current one marked; the phone reads it in the console.
function Log({ events, at }: { events: ReplayEvent[]; at: number }) {
  const i = eventAt(events, at);
  const rows = events.slice(Math.max(0, i - 9), i + 1).reverse();
  if (!rows.length) return null;
  return (
    <View style={{ marginTop: space[4], borderRadius: radius.card, backgroundColor: F.panel, borderWidth: 1, borderColor: F.edge, paddingVertical: space[2], paddingHorizontal: space[3], gap: 4 }}>
      <Rivets />
      <Text style={{ fontSize: type.caption.fontSize, fontWeight: "800", color: F.muted, letterSpacing: 1, marginBottom: 2 }}>LOG</Text>
      {rows.map((e, n) => (
        <View key={`${e.at}-${n}`} style={{ flexDirection: "row", gap: space[3], paddingLeft: space[2], borderLeftWidth: 2, borderColor: n === 0 ? F.hazard : "transparent" }}>
          <Text style={{ fontSize: type.meta.fontSize, color: F.muted, fontFamily: MONO }}>{e.clock}</Text>
          <Text numberOfLines={1} style={{ flex: 1, fontSize: type.meta.fontSize, color: n === 0 ? F.text : F.muted }}>{e.what}</Text>
        </View>
      ))}
    </View>
  );
}

// The console under the line: play or pause, the track (one tick per event, a broken line over a long quiet gap,
// now at the right end), next event, speed and Now. The knob and the played part move by transform only.
function ReplayBar(p: ReplayProps) {
  const { compact, reduceMotion } = useUi();
  const [width, setWidth] = useState(0);
  const live = p.at >= p.now;
  const i = eventAt(p.events, p.at);
  const { x, broken } = trackStops(p.events, p.now, 30 * 60_000);
  const fraction = live ? 1 : i < 0 ? 0 : x[i];
  const k = useMeter(fraction, reduceMotion);
  const event = p.events[i];
  return (
    <View style={{ borderTopWidth: 1, borderColor: F.edge, backgroundColor: F.panel, paddingHorizontal: space[4], paddingTop: space[2], paddingBottom: compact ? space[4] : space[3], gap: space[2] }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Btn kind="secondary" label={p.range} iconRight="ChevronDown" a11y={`Range: ${p.range}`} onPress={p.onRange} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ textAlign: "right", fontSize: type.meta.fontSize, color: live ? F.muted : F.text, fontFamily: MONO }}>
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
            return <View key={n} style={{ position: "absolute", left: at * width, width: (to - at) * width, height: 0, borderTopWidth: 2, borderStyle: broken[n] ? "dashed" : "solid", borderColor: F.edge }} />;
          })}
          <Animated.View pointerEvents="none" style={{ position: "absolute", left: 0, width: 1, height: 2, backgroundColor: F.hazard, transformOrigin: "0% 50%", transform: [{ scaleX: k.interpolate({ inputRange: [0, 1], outputRange: [0, Math.max(1, width)] }) }] }} />
          {p.events.map((e, n) => (
            <Press key={n} accessibilityRole="button" accessibilityLabel={`${e.clock} · ${e.what}`} title={`${e.clock} · ${e.what}`} hover={false} hitSlop={{ top: 12, bottom: 12, left: 4, right: 4 }}
              onPress={() => p.onScrub(e.at)} style={{ position: "absolute", left: x[n] * width - 4, width: 8, height: 16, alignItems: "center", justifyContent: "center" }}>
              <View style={{ width: 2, height: 10, borderRadius: 1, backgroundColor: n <= i || live ? F.text : F.steel }} />
            </Press>
          ))}
          <View style={{ position: "absolute", right: -4, width: 8, height: 8, borderRadius: 4, backgroundColor: F.ok }} />
          <Animated.View pointerEvents="none" style={{ position: "absolute", left: -8, width: 16, height: 16, borderRadius: 4, borderWidth: 2, borderColor: F.panel, backgroundColor: F.hazard,
            transform: [{ translateX: k.interpolate({ inputRange: [0, 1], outputRange: [0, Math.max(1, width)] }) }] }} />
        </View>
        <IconButton icon="SkipForward" label="Next event" onPress={p.onNext} />
        <Btn kind="quiet" label={`${p.speed}×`} a11y={`Speed ${p.speed} times`} onPress={p.onSpeed} />
        {compact ? null : <Btn kind="secondary" label="Now" icon="Radio" a11y="Back to now" disabled={live} onPress={p.onNow} />}
      </View>
    </View>
  );
}
