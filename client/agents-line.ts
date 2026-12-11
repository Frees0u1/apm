// The Agents tab as a production line (docs/design.md section 10): every work item is a crate riding one conveyor through
// the stations, the robot of the agent working on it stands on the crate, and the engine runs the line. Pure: the layout
// (where every crate sits), the order at a station, the replay track and which crates or robots just arrived, so the
// view only animates between places this module computes, and the tests cover them.
import type { CardAgent } from "../shared/agents.ts";

export const STATIONS = ["plan", "implement", "verify", "review", "merge"] as const;
export type Station = (typeof STATIONS)[number];
export const STATION_LABEL: Record<Station, string> = { plan: "Plan", implement: "Implement", verify: "Verify", review: "Review", merge: "Merge" };

export type Tone = "ok" | "warn" | "danger" | "muted";
// One item on the line. `prs` oldest first (a retry or a split shows as a second PR); `since` is when it reached its
// station (ms); `waitsOnYou` marks a crate held for the maintainer (an approval); `paused`, its run waits for quota.
export type Crate = {
  issue: number; title: string; prs: number[]; station: Station | "shipped"; agents: CardAgent[]; since: number;
  waitsOnYou?: boolean; paused?: boolean;
};
// What the engine does at a station, in two or three words, and its slots (`2 of 3`).
export type StationState = { station: Station; word: string; tone: Tone; slots: string | null };
export type EngineHead = { word: string; tone: Tone; facts: string[]; running: boolean };
// `repo`: agents that work for the repository rather than an item (setup), shown in the control booth.
export type LineData = { crates: Crate[]; stations: StationState[]; engine: EngineHead; shipped: number; repo: CardAgent[] };
export type ReplayEvent = { at: number; clock: string; what: string };

/* ---------- Geometry ---------- */

export type Bay = { station: Station; x: number; y: number; w: number; dir: 1 | -1; plateH: number; zoneH: number };
export type Geometry = {
  compact: boolean; width: number; height: number; bays: Bay[]; bin: { x: number; y: number; w: number; h: number };
  crateW: number; crateH: number; robot: number; pitch: number; belt: number; chute: number;
};

// Phone: the line zig-zags down the screen, one bay per station, each bay running the other way from the last, so a
// crate leaves a bay at one end and drops onto the next bay at the same end. Wide: one straight line left to right.
// The Shipped bin is the end of the merge bay.
export function lineGeometry(compact: boolean, width: number): Geometry {
  if (compact) {
    // Sized so the whole line fits a 390 x 844 phone between the booth and the replay console.
    const plateH = 24, zoneH = 84, chute = 14, binW = 64, pad = 12;
    const bays: Bay[] = STATIONS.map((station, i) => ({
      station, x: pad, y: i * (plateH + zoneH + chute), w: width - 2 * pad - (station === "merge" ? binW + 8 : 0), dir: i % 2 ? -1 : 1, plateH, zoneH,
    }));
    const last = bays[bays.length - 1];
    return {
      compact, width, height: last.y + plateH + zoneH, bays, bin: { x: width - pad - binW, y: last.y + plateH, w: binW, h: zoneH },
      crateW: 56, crateH: 32, robot: 24, pitch: 62, belt: 12, chute,
    };
  }
  const plateH = 56, zoneH = 120, binW = 104;
  const seg = (width - binW) / STATIONS.length;
  const bays: Bay[] = STATIONS.map((station, i) => ({ station, x: i * seg, y: 0, w: seg, dir: 1, plateH, zoneH }));
  return { compact, width, height: plateH + zoneH, bays, bin: { x: width - binW, y: plateH, w: binW, h: zoneH }, crateW: 64, crateH: 40, robot: 30, pitch: 72, belt: 14, chute: 0 };
}

// How many crates a bay shows side by side.
export const capacity = (g: Geometry, b: Bay) => Math.max(1, Math.floor((b.w - 16 - g.crateW) / g.pitch) + 1);
// The top of the belt in a bay: crates stand on it.
export const beltTop = (g: Geometry, b: Bay) => b.y + b.plateH + b.zoneH - g.belt;

// Slot 0 is at the bay's exit end, so the crate that has waited longest is the next to leave.
export function slotAt(g: Geometry, b: Bay, i: number): { x: number; y: number } {
  const y = beltTop(g, b) - g.crateH;
  const x = b.dir === 1 ? b.x + b.w - 8 - g.crateW - i * g.pitch : b.x + 8 + i * g.pitch;
  return { x, y };
}

// Needs input first (a robot asking, or the crate held for you), then crates with a robot on them, then the queue; the
// longest waiting first within each. So a pile only ever hides crates nobody works on.
const rank = (c: Crate) => (c.waitsOnYou || c.agents.some((a) => a.status === "attention") ? 0 : c.agents.length ? 1 : 2);
export const stationOrder = (list: readonly Crate[]) => [...list].sort((a, b) => rank(a) - rank(b) || a.since - b.since || a.issue - b.issue);

export type Place = { x: number; y: number; shown: boolean };
export type Pile = { station: Station; x: number; y: number; count: number };

// Where every crate stands. A bay that cannot show all its crates shows the first ones and a pile with the count of the
// rest at its last slot; the crates in the pile stand there hidden, so they move out of it when they move on. Shipped
// crates go into the bin and fade there.
export function placeCrates(g: Geometry, crates: readonly Crate[]): { places: Map<number, Place>; piles: Pile[] } {
  const places = new Map<number, Place>();
  const piles: Pile[] = [];
  for (const b of g.bays) {
    const here = stationOrder(crates.filter((c) => c.station === b.station));
    const cap = capacity(g, b);
    const overflow = here.length > cap;
    here.forEach((c, i) => {
      const slot = slotAt(g, b, overflow ? Math.min(i, cap - 1) : i);
      places.set(c.issue, { ...slot, shown: !overflow || i < cap - 1 });
    });
    if (overflow) piles.push({ station: b.station, ...slotAt(g, b, cap - 1), count: here.length - (cap - 1) });
  }
  const bin = { x: g.bin.x + (g.bin.w - g.crateW) / 2, y: g.bin.y + g.bin.h - g.belt - g.crateH };
  for (const c of crates) if (c.station === "shipped") places.set(c.issue, { ...bin, shown: false });
  return { places, piles };
}

// The way a crate travels from one place to another, as waypoints after its start. On one row it slides straight there.
// Between rows it rides to a turn column, drops (or, sent back, rises) to the new row and slides to its slot: going on,
// the turn is the exit end of the bay it leaves; going back, the exit end of the bay it returns to, which on the
// zig-zag sits right above the entry end of the bay it leaves. So a crate never cuts across a bay.
export function route(g: Geometry, from: { station: Station; x: number; y: number }, to: { station: Station | "shipped"; x: number; y: number }): { x: number; y: number }[] {
  if (from.y === to.y || from.station === to.station) return [{ x: to.x, y: to.y }];
  const fromIndex = STATIONS.indexOf(from.station);
  const toIndex = to.station === "shipped" ? STATIONS.length : STATIONS.indexOf(to.station);
  const turnBay = toIndex > fromIndex ? g.bays[fromIndex] : g.bays[Math.min(toIndex, STATIONS.length - 1)];
  const col = slotAt(g, turnBay, 0).x;
  return [...(from.x === col ? [] : [{ x: col, y: from.y }]), { x: col, y: to.y }, ...(col === to.x ? [] : [{ x: to.x, y: to.y }])];
}

/* ---------- Changes between two frames ---------- */

// The crates that are new on the line (they drop onto the plan bay) and the robots that just stepped onto a crate.
// Nothing is new on the first frame.
export function arrivals(prev: LineData | null, next: LineData): { crates: Set<number>; robots: Set<string> } {
  if (!prev) return { crates: new Set(), robots: new Set() };
  const had = new Set(prev.crates.map((c) => c.issue));
  const rode = new Set(prev.crates.flatMap((c) => c.agents.map((a) => `${c.issue}/${a.id}`)));
  return {
    crates: new Set(next.crates.filter((c) => !had.has(c.issue)).map((c) => c.issue)),
    robots: new Set(next.crates.flatMap((c) => c.agents.filter((a) => !rode.has(`${c.issue}/${a.id}`)).map((a) => `${c.issue}/${a.id}`))),
  };
}

/* ---------- Replay ---------- */

// The index of the last event at or before `at`, or -1 before the first.
export function eventAt(events: readonly ReplayEvent[], at: number): number {
  let i = -1;
  for (let k = 0; k < events.length && events[k].at <= at; k++) i = k;
  return i;
}

// Where each event sits on the scrubber (0..1), now at 1. A gap longer than `cap` takes only `cap` of track and is drawn
// broken, so a quiet night does not push the day into a corner. `broken[i]` is the segment after event i.
export function trackStops(events: readonly ReplayEvent[], now: number, cap: number): { x: number[]; broken: boolean[] } {
  if (!events.length) return { x: [], broken: [] };
  const ends = [...events.map((e) => e.at), Math.max(now, events[events.length - 1].at)];
  const gaps = ends.slice(1).map((t, i) => t - ends[i]);
  const spans = gaps.map((gap) => Math.min(gap, cap));
  const total = spans.reduce((s, x) => s + x, 0) || 1;
  const x: number[] = [];
  let run = 0;
  for (let i = 0; i < events.length; i++) {
    x.push(run / total);
    run += spans[i];
  }
  return { x, broken: gaps.map((gap) => gap > cap) };
}
