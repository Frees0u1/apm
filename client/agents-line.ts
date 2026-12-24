// The Agents tab as a production line (docs/design.md section 10), seen from above: six station rows
// (plan, implement, review, verify, approval, merge), crossed by one conveyor lane per work item. An item's crate runs down its
// lane through the stations, the robot of each agent working on it stands on the crate, and every station the crate
// passed keeps a stamp, so a lane read top to bottom is the item's lifecycle and its hand-offs between roles. Pure:
// sizes, where a crate stands, the order of the lanes and the queue, the hand-backs, what is new between two frames and
// the replay track, so the view only animates between places this module computes, and the tests cover them.
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { STATIONS, type Crate, type LineData, type LineEvent, type ReplayEvent, type ShipItem, type Station, type Stamp } from "../shared/agents-line.ts";
import { visibleAgents } from "../shared/agents.ts";

// The line's data types and their schemas live in shared/agents-line.ts (the board RPCs parse with them).
export { STATIONS };
export type { Crate, EngineHead, LineData, LineEvent, ReplayEvent, ShipItem, Stamp, Station, StationState, Tone } from "../shared/agents-line.ts";
export const STATION_LABEL: Record<Station, string> = { plan: "Plan", implement: "Implement", review: "Review", verify: "Verify", approval: "Approval", merge: "Merge" };

// The factory floor: dark steel, a hazard yellow for what needs you, kraft crates.
export const FACTORY = {
  floor: "#13151a", floorAlt: "#171a20", panel: "#1d2127", plate: "#282d35", edge: "#3b414b", text: "#eef0f3", muted: "#a3aab4",
  belt: "#0a0b0d", tread: "#343a42", roller: "#4c525c", steel: "#6e7580",
  hazard: "#f2b705", ok: "#3ddc84", warn: "#ffb020", danger: "#ff6a5f", merge: "#b794ff", mergeEdge: "#6a42c0",
  crate: "#b8854e", crateEdge: "#7a5330", crateInk: "#2a1d10", sticker: "#efe6d2", visor: "#0e1114", eye: "#e8f1ff",
};

/* ---------- The robot ---------- */

// The robot of the promo video (docs/design.md 10.3), in drawing units: a 40 x 46 box with the antenna and its lamp, a
// rounded head, a dark visor with two eyes, and the body. While the agent waits on you a dashed ring (radius 26 around
// 20,22) surrounds it, and while it works it bobs up and down by `bob` of its height.
export const ROBOT = { w: 40, h: 46, headW: 32, ring: { cx: 20, cy: 22, r: 26, stroke: 1.6 }, bob: 0.04 } as const;
// The robot in a box `h` px tall: `u` is px per drawing unit, the largest that keeps the ring and the bob range inside the
// box. `top`: the drawing's top at rest. `bob`: the px it moves each way. `w`: the drawing's width (the ring stands out of it
// at the sides). `step`: how far the next robot on a crate starts, so the heads stand side by side.
export function robotBox(h: number) {
  const { ring } = ROBOT;
  const bob = ROBOT.bob * ROBOT.h;
  const above = ring.r + ring.stroke / 2 - ring.cy + bob;
  const below = ring.cy + ring.r + ring.stroke / 2 - ROBOT.h + bob;
  const u = h / (above + ROBOT.h + below);
  return { u, h, w: ROBOT.w * u, top: above * u, bob: bob * u, step: ROBOT.headW * u };
}
// The width of `n` robots side by side on a crate whose riders row is `h` px tall.
export const robotsW = (h: number, n: number) => { const b = robotBox(h); return n > 0 ? b.w + (n - 1) * b.step : 0; };
// The height of a robot box in the control booth (the booth row keeps its height).
export const BOOTH_ROBOT_H = 38;
// The phase (0..1) of a robot's bob: one per lane (the issue number) or per booth robot (its agent id), so robots do not
// move in step. The golden ratio puts neighbouring numbers far apart on the cycle.
export function bobPhase(key: number | string): number {
  let n = typeof key === "number" ? key : 0;
  if (typeof key === "string") for (let i = 0; i < key.length; i++) n = (n * 31 + key.charCodeAt(i)) >>> 0;
  const f = (n * 0.6180339887) % 1;
  return f < 0 ? f + 1 : f;
}

/* ---------- Geometry ---------- */

// `side`: the station column on the left; `laneW`: one item's lane; `headH`: the lane's head (number and title); `bandH`:
// one station row, as tall as the tallest cell group needs (`bandHeight`); `binH`: the Shipped row at the bottom; `track`:
// the conveyor's width; `fit`: how many lanes show side by side in `width`.
// `stamp`: a stamp ring; `ring`: the Approval mark's ring with `ringGap` and `under` (the line under it); `riderH`: the
// robots' height above a crate (12 + 1.18 robots); the robot's drawing scales to fit it (`robotBox`). The marks and labels in a lane take their sizes from here (`laneBoxes`).
export type Geometry = {
  compact: boolean; side: number; laneW: number; headH: number; bandH: number; binH: number; height: number;
  crateW: number; crateH: number; robot: number; track: number; fit: number;
  stamp: number; ring: number; ringGap: number; under: number; riderH: number;
};

// On a phone the station column is narrow and the lanes share the rest: at least three lanes, each as wide as the room
// allows, so no lane is ever cut off at the right edge. Wide keeps its fixed lane width.
const PHONE_MIN_LANE = 80;
const PHONE_LANES = 3;

// A lane with no agent adds one single-line state label under the number and title.
export const IDLE_HEAD = 16;

// The robots' height above a crate: the robot, its ring and its bob range (`robotBox`).
const riderHeight = (robot: number) => Math.round(12 + 1.18 * robot);

// The height of a station row: the tallest group a cell can hold, with ROW_PAD above and below it. That group is a crate
// with robots and, over them, the tallest mark of the crate's own station (the Approval mark with its line, the `You` hold
// tag, the `Merging` card, the Rework or `SKIP` pill). Every other cell group (a stamp block, with the Rework pill under it
// at Merge) is lower.
type Sizes = { crateH: number; riderH: number; ring: number; ringGap: number; under: number };
const bandHeight = (d: Sizes) => 2 * ROW_PAD + d.crateH + d.riderH + FLAG_GAP + Math.max(d.ring + d.ringGap + d.under, HOLD_H, CARD_H, SKIP_H);

// `idleHead`: a lane in view has no agent (Crate.idle), so every lane's head grows by IDLE_HEAD.
export function lineGeometry(compact: boolean, width: number, idleHead = false): Geometry {
  const more = idleHead ? IDLE_HEAD : 0;
  if (compact) {
    const side = 60;
    const fit = Math.max(PHONE_LANES, Math.floor((width - side) / PHONE_MIN_LANE));
    const s = { crateH: 29, riderH: riderHeight(18), ring: 18, ringGap: 1, under: 10 };
    const d = { side, laneW: Math.floor((width - side) / fit), headH: 36 + more, bandH: bandHeight(s), binH: 50, crateW: 48, robot: 18, track: 10, stamp: 20, ...s };
    return { compact, ...d, height: d.headH + STATIONS.length * d.bandH + d.binH, fit };
  }
  const s = { crateH: 36, riderH: riderHeight(26), ring: 24, ringGap: 2, under: 11 };
  const d = { side: 152, laneW: 100, headH: 44 + more, bandH: bandHeight(s), binH: 56, crateW: 64, robot: 26, track: 12, stamp: 24, ...s };
  return { compact, ...d, height: d.headH + STATIONS.length * d.bandH + d.binH, fit: Math.max(1, Math.floor((width - d.side) / d.laneW)) };
}

/* ---------- Replay speed ---------- */

// Replay steps from event to event; one step takes STEP_MS at 1x, and the speed divides it.
// The client's local midnight. Kept for callers that still read it; the replay ranges use rolling windows.
export function dayStart(now: number): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

export type RangeQuery = { since: string } | { issue: number };

// The replay ranges the sheet offers: three rolling windows and one issue's life (`issue:212`).
export const PRESET_RANGES = [
  { key: "day", label: "Last day", days: 1 },
  { key: "week", label: "Last week", days: 7 },
  { key: "month", label: "Last month", days: 30 },
] as const;
export type PresetRangeKey = (typeof PRESET_RANGES)[number]["key"];

const DAY_MS = 24 * 60 * 60 * 1000;

// The `apm.line.events` input a range key names: a rolling window (`day`, `week`, `month`) or one issue's life (`issue:212`).
// A key without a positive safe integer gives null, so no request carries a NaN (JSON turns it into null, which the server refuses).
// The server still accepts `sinceMerge`; the sheet no longer offers it.
export function rangeQuery(key: string, now = Date.now()): RangeQuery | null {
  const preset = (PRESET_RANGES as readonly { key: string; days: number }[]).find((p) => p.key === key);
  if (preset) return { since: new Date(now - preset.days * DAY_MS).toISOString() };
  const m = /^issue:([1-9]\d*)$/.exec(key);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isSafeInteger(n)) return null;
  return { issue: n };
}

// Whether a pending range pick may enter the replay at its first event: only on the picked key's fresh,
// successful events. A cached response still fetching, a failed read, or another key's data never enters.
export function shouldEnterReplay(enterKey: string | null, rangeKey: string, hasData: boolean, isFetching: boolean, hasError: boolean): boolean {
  return enterKey !== null && enterKey === rangeKey && hasData && !isFetching && !hasError;
}

// The pending auto-enter key after one replay action. A pick arms the picked key; a manual move
// (scrub, play-next, return-to-live) or the guarded jump itself clears it, so a late response
// never jumps away from a position the maintainer chose.
export function pendingEnterKey(event: { kind: "pick"; key: string } | { kind: "clear" }): string | null {
  return event.kind === "pick" ? event.key : null;
}

// The Task life field after the Range sheet opens or closes: the current issue number while open
// on its issue range, else empty. The old draft and error never survive an open or a close.
export function taskLifeDraft(openRangeKey: string | null): string {
  return openRangeKey !== null && openRangeKey.startsWith("issue:") ? openRangeKey.slice(6) : "";
}

// A range key the sheet can commit without any RPC: a preset, or one issue's life. Pure, so the tab can
// decide during render whether the query runs; the `since` time is still computed when the query runs.
export function validRangeKey(key: string): boolean {
  if ((PRESET_RANGES as readonly { key: string }[]).some((p) => p.key === key)) return true;
  return parseIssueInput(key.startsWith("issue:") ? key.slice(6) : "") !== null;
}

// The issue number a maintainer typed for Task life: a positive safe integer, else null. Blank, zero, negative,
// fractional, malformed and unsafe values give null without any RPC, so the sheet shows its own message.
export function parseIssueInput(text: string): number | null {
  const t = text.trim();
  if (!/^[1-9]\d*$/.test(t)) return null;
  const n = Number(t);
  if (!Number.isSafeInteger(n)) return null;
  return n;
}

export const STEP_MS = 1600;
export const SPEEDS = [1, 5, 10, 30, 60] as const;
export const DEFAULT_SPEED = 10;
// Full screen (docs/design.md 10.2): on only while the Agents view is shown and no page (Settings, the APM configuration) covers it.
export const agentsFullOn = (full: boolean, view: string, panelOpen: boolean) => full && view === "agents" && !panelOpen;
// Where the Board is: a change of view, page or repository ends full screen (a repository switch remounts the tab with another line).
export const agentsFullPlace = (view: string, panel: string | null, repo: string) => `${view}|${panel}|${repo}`;
// Escape leaves full screen only when nothing of the tab is open on top of it: a sheet closes on that key first.
export const escapeLeavesFull = (o: { full: boolean; sheetOpen: boolean; key: string }) => o.full && !o.sheetOpen && o.key === "Escape";
export const nextSpeed = (s: number) => SPEEDS[(SPEEDS.indexOf(s as (typeof SPEEDS)[number]) + 1) % SPEEDS.length];
export const stepMs = (speed: number) => STEP_MS / speed;

// The speed the maintainer chose, kept while the page lives (it survives a tab or repository switch, not a reload).
let sessionSpeed = DEFAULT_SPEED;
export const readSpeed = () => sessionSpeed;
export const writeSpeed = (s: number) => { sessionSpeed = s; };

// The top of station row `i` (STATIONS.length is the Shipped row).
export const bandTop = (g: Geometry, i: number) => g.headH + i * g.bandH;
// The cell rule: every mark of a lane stands inside its own cell (the lane crossed with one station row), and the marks of
// one cell are one group whose middle is the middle of the cell. `rowGroupTop`: the top of a group `h` px tall in row `i`.
// `bandHeight` makes every row tall enough for its tallest group.
export const rowGroupTop = (g: Geometry, i: number, h: number) => bandTop(g, i) + Math.round((g.bandH - h) / 2);
// The tops of a stack of marks (`hs`, top to bottom, FLAG_GAP between two) centered in row `i`.
function cellStack(g: Geometry, i: number, hs: readonly number[]): number[] {
  let y = rowGroupTop(g, i, hs.reduce((a, h) => a + h, 0) + FLAG_GAP * (hs.length - 1));
  return hs.map((h) => { const top = y; y += h + FLAG_GAP; return top; });
}
// The group a crate makes in its row: its robots (when it has any) stand directly above it.
const crateGroupH = (g: Geometry, riders: boolean) => g.crateH + (riders ? g.riderH : 0);
// Where a shipped crate's top stands: in the middle of the bin. A crate at a station takes its top from `laneTops`.
const shippedTop =(g: Geometry) => bandTop(g, STATIONS.length) + (g.binH - g.crateH) / 2;

// Whether the Merging pill shows: only for a crate at Merge with an active merge attempt. A crate that only waits at Merge
// shows none.
export const mergeRuns = (c: Pick<Crate, "merge" | "station">): boolean => !!c.merge && c.station === "merge";
// Whether a crate that left the line wraps up and drops into the ship belt: only a crate that just shipped, and not on a
// first frame, a backward scrub or reduced motion (`shipAnimates`), which place it at once.
export const wrapsOnShip = (leaving: boolean, animates: boolean): boolean => leaving && animates;

/* ---------- Marks and labels in a lane ---------- */

// The sizes of the marks and labels that are not in `Geometry`: the PR label under a stamp, a status card or text line, the
// hold tag, the Skip pill and the crate's chips (`CHIP_IN` of a chip sits on the crate's edge, the rest stands outside it).
export const STAMP_PR = 11;
export const STAMP_GAP = 2;
export const CARD_H = 20;
export const TEXT_H = 12;
export const HOLD_H = 20;
export const SKIP_H = 18;
// A chip holds one or two characters (`×2`, `+3`, `9+`); `chipText` caps a count at `9+`, so no chip is wider than CHIP.
export const CHIP = 18;
const CHIP_IN = 3;
export const chipText = (prefix: string, n: number) => (n > 9 ? "9+" : `${prefix}${n}`);
// The `×N` chip's foot stands this far below the crate.
export const CHIP_FOOT = 2;
// The room a row keeps above and below its tallest cell group: the `×N` chip's foot stays in the row.
export const ROW_PAD = CHIP_FOOT;
// Where the crate's chips stand against its top: `+N` on the right edge, `×N` on the right edge with its foot `CHIP_FOOT` px
// below the crate, the quota hourglass on the left edge at the crate's middle, clear of the robots above.
export const chipDy = (g: Geometry) => ({ more: -10, visits: g.crateH - CHIP + CHIP_FOOT, hourglass: Math.round((g.crateH - CHIP) / 2) });
export type Rect = { x: number; y: number; w: number; h: number };
// The one anchor rule of every lane chip (`×N`, `+N`, the quota hourglass): against its anchor's box (a crate or a stamp ring),
// `CHIP_IN` px of the chip sit on the anchor's edge and the rest stands outside it, on the right or the left; `dy` is the
// chip's top against the anchor's top. The view and `laneBoxes` both place chips with this.
export const chipBox = (anchor: Rect, side: "left" | "right", dy: number): Rect => ({
  x: side === "right" ? anchor.x + anchor.w - CHIP_IN : anchor.x - (CHIP - CHIP_IN), y: anchor.y + dy, w: CHIP, h: CHIP,
});
// The stamp's `×N` chip stands on the ring's right edge, level with the ring's top.
export const STAMP_CHIP_DY = 0;
// The space between two marks of one cell group.
export const FLAG_GAP = 1;
// The widest text each label can take (px), so the boxes of a lane hold the real text.
const LABEL_W = { stampPr: 32, skip: 36, hold: 48, card: 66 } as const;
// The Rework pill is drawn this wide: narrower on a phone, so an 80 px lane keeps room for the loop arm left of it.
export const reworkW = (g: Geometry) => (g.compact ? 60 : 66);

// A stamp block: the ring, and under it the PR it handled when it has one.
export const stampBlock = (g: Geometry, pr: boolean) => g.stamp + (pr ? STAMP_GAP + STAMP_PR : 0);
// The Approval mark: its ring, and under a decision the line with the approver.
export const markBlock = (g: Geometry, under: boolean) => g.ring + (under ? g.ringGap + g.under : 0);

// The back plates of a pile (queue) stand this far above the pile's front crate.
export const PILE_BACK = 6;
// Where a queue pile's front crate stands: the pile (front crate and back plates) is one group, centered in its row.
export const pileTop = (g: Geometry, s: Station) => rowGroupTop(g, STATIONS.indexOf(s), g.crateH + PILE_BACK) + PILE_BACK;

// What a lane draws, as the view reads it from a crate (`laneDraw`): the stamps (with their PR and how often the crate
// passed), the Skip pill, the Approval mark, the hold tag, the Merging card, the Rework pill, and the crate with its robots
// and chips.
export type LaneDraw = {
  station: Station | "shipped"; stamps: readonly { station: Station; pr: boolean; visits: number }[]; skip: boolean; approval: { under: boolean } | null;
  hold: boolean; merging: boolean; rework: boolean; robots: number; more: boolean; visits: number; paused: boolean;
};
type LaneTops ={ crate: number; stamps: Partial<Record<Station, number>>; skip: number | null; approval: number | null; hold: number | null; card: number | null; rework: number | null };
type OwnKey = "approval" | "hold" | "skip" | "rework" | "card";
const rowOf = (s: Station) => STATIONS.indexOf(s);

// Every top a lane draws (null for a mark the lane does not draw), by the cell rule (`rowGroupTop`):
// - At the crate's station (`station`), the marks of that station stand in a stack over the crate and its robots, and the
//   stack, the robots and the crate are one group: the Approval mark or the `You` hold tag at Approval, the `SKIP` pill at
//   Review, the Rework pill or the `Merging` card at Merge.
// - In any other cell the group is the stamp block, the `SKIP` pill (it replaces the Review stamp) or the Approval mark; at
//   Merge, the Rework pill under the stamp block when there is one.
// `laneDraw` leaves out the stamp of the station the crate is at, so the lane draws no stamp there. The Merging card and the Rework pill never show
// together: the engine records the merge failure before the hand-back, and a later merge attempt clears the Rework mark,
// so while a merge runs the cell shows the card.
type Marks = Omit<LaneDraw, "station" | "robots" | "more" | "visits" | "paused">;
export function laneTops(g: Geometry, station: Station | "shipped", riders: boolean, d: Marks): LaneTops {
  const rework = d.rework && !(station === "merge" && d.merging);
  const t: LaneTops = { crate: shippedTop(g), stamps: {}, skip: null, approval: null, hold: null, card: null, rework: null };
  if (station !== "shipped") {
    const own = ownStack(g, station, d, rework);
    const ys = cellStack(g, rowOf(station), [...own.map(([, h]) => h), crateGroupH(g, riders)]);
    own.forEach(([k], n) => { t[k] = ys[n]; });
    t.crate = ys[own.length] + (riders ? g.riderH : 0);
  }
  if (d.approval && station !== "approval") t.approval = cellStack(g, rowOf("approval"), [markBlock(g, d.approval.under)])[0];
  if (d.skip && station !== "review") t.skip = cellStack(g, rowOf("review"), [SKIP_H])[0];
  stampTops(g, d, rework && station !== "merge", t);
  return t;
}
// The marks of the crate's own station, top to bottom.
function ownStack(g: Geometry, station: Station, d: Marks, rework: boolean): [OwnKey, number][] {
  if (station === "approval") return d.approval ? [["approval", markBlock(g, d.approval.under)]] : d.hold ? [["hold", HOLD_H]] : [];
  if (station === "review") return d.skip ? [["skip", SKIP_H]] : [];
  if (station === "merge") return d.merging ? [["card", CARD_H]] : rework ? [["rework", SKIP_H]] : [];
  return [];
}
// The stamp blocks (the `SKIP` pill replaces the Review stamp), and the Rework pill under the Merge stamp block when it stands
// in the Merge cell without the crate (`reworkBelow`).
function stampTops(g: Geometry, d: Marks, reworkBelow: boolean, t: LaneTops) {
  for (const s of d.stamps) {
    if (s.station === "review" && d.skip) continue;
    const below = s.station === "merge" && reworkBelow;
    const ys = cellStack(g, rowOf(s.station), below ? [stampBlock(g, s.pr), SKIP_H] : [stampBlock(g, s.pr)]);
    t.stamps[s.station] = ys[0];
    if (below) t.rework = ys[1];
  }
  if (reworkBelow && t.rework === null) t.rework = cellStack(g, rowOf("merge"), [SKIP_H])[0];
}

export type LaneItem = "stamp" | "stamp-pr" | "stamp-visits" | "skip" | "approval" | "approval-under" | "hold" | "merging" | "rework" | "robots" | "crate" | "chip-more" | "chip-visits" | "hourglass";
// `cell`: the station row the box belongs to (the Shipped row for a shipped crate).
export type LaneBox = { item: LaneItem; cell: Station | "shipped"; x: number; y: number; w: number; h: number };
// The rectangle of every mark and label in one lane (x from the lane's left, y from the top of the line), the same
// numbers the view draws with. The tests check that no two of them overlap, that each stays inside its own cell, and that
// the group of each cell is centered in it.
export function laneBoxes(g: Geometry, d: LaneDraw): LaneBox[] {
  const out: LaneBox[] = [];
  const mid = (w: number) => (g.laneW - w) / 2;
  const t = laneTops(g, d.station, d.robots > 0, d);
  for (const s of d.stamps) {
    const y = t.stamps[s.station];
    if (y === undefined) continue;
    const cell = s.station;
    out.push({ item: "stamp", cell, x: mid(g.stamp), y, w: g.stamp, h: g.stamp });
    if (s.pr) out.push({ item: "stamp-pr", cell, x: mid(LABEL_W.stampPr), y: y + g.stamp + STAMP_GAP, w: LABEL_W.stampPr, h: STAMP_PR });
    if (s.visits > 1) out.push({ item: "stamp-visits", cell, ...chipBox({ x: mid(g.stamp), y, w: g.stamp, h: g.stamp }, "right", STAMP_CHIP_DY) });
  }
  if (t.skip !== null) out.push({ item: "skip", cell: "review", x: mid(LABEL_W.skip), y: t.skip, w: LABEL_W.skip, h: SKIP_H });
  if (d.approval && t.approval !== null) {
    out.push({ item: "approval", cell: "approval", x: mid(g.ring), y: t.approval, w: g.ring, h: g.ring });
    if (d.approval.under) out.push({ item: "approval-under", cell: "approval", x: UNDER_X, y: t.approval + g.ring + g.ringGap, w: g.laneW - 2 * UNDER_X, h: g.under });
  }
  if (t.hold !== null) out.push({ item: "hold", cell: "approval", x: mid(LABEL_W.hold), y: t.hold, w: LABEL_W.hold, h: HOLD_H });
  if (t.card !== null) out.push({ item: "merging", cell: "merge", x: mid(LABEL_W.card), y: t.card, w: LABEL_W.card, h: CARD_H });
  if (t.rework !== null) out.push({ item: "rework", cell: "merge", x: mid(reworkW(g)), y: t.rework, w: reworkW(g), h: SKIP_H });
  if (d.station !== "shipped") {
    const cell = d.station;
    const top = t.crate;
    const left = (g.laneW - g.crateW) / 2;
    if (d.robots) { const w = robotsW(g.riderH, d.robots); out.push({ item: "robots", cell, x: mid(w), y: top - g.riderH, w, h: g.riderH }); }
    out.push({ item: "crate", cell, x: left, y: top, w: g.crateW, h: g.crateH });
    const dy = chipDy(g);
    const anchor = { x: left, y: top, w: g.crateW, h: g.crateH };
    if (d.more) out.push({ item: "chip-more", cell, ...chipBox(anchor, "right", dy.more) });
    if (d.visits > 1) out.push({ item: "chip-visits", cell, ...chipBox(anchor, "right", dy.visits) });
    if (d.paused) out.push({ item: "hourglass", cell, ...chipBox(anchor, "left", dy.hourglass) });
  }
  return out;
}

// What a lane draws for crate `c` with its marks placed for the crate at `station` (the view places the marks of the
// crate's own station where the crate settled) and `robots` robots drawn on it. The stamps leave out the station the
// crate is at (`c.station`), also while the crate glides there from `station`: the one stamp set the view draws and the
// loops reach.
export function laneDraw(c: Crate, station: Station | "shipped", robots: number): LaneDraw {
  const approval = approvalMark(c);
  return {
    station,
    stamps: STATIONS.flatMap((s) => { const st = s === c.station ? null : stampAt(c, s); return st ? [{ station: s, pr: !!st.stamp.pr, visits: st.visits }] : []; }),
    skip: !!skipAt(c), approval: approval ? { under: !!approval.under } : null, hold: holdsForYou(c) && !approval, merging: mergeRuns(c), rework: !!reworkLoop(c),
    robots, more: visibleAgents(c.agents).hidden.length > 0, visits: c.station === "shipped" ? 1 : visitsNow(c), paused: !!c.paused,
  };
}

// A hand-back loop on the lane's left, the one drawing that crosses cells: from the mark that sent the crate back up to
// the station it went back to. `x`: the loop's left; `bottom`, `top`: the y of its two arms; `bottomEnd`, `topEnd`: where
// each arm stops (the left edge of the box it reaches, never left of `x`).
export type Loop = { x: number; top: number; bottom: number; topEnd: number; bottomEnd: number };
// The loop line is 2 px wide (x LOOP_X to LOOP_X + 2). Its chevron, a CHEVRON px disc centered on the line halfway up,
// stays inside the lane. The approver line under the Approval mark keeps clear of the loop line (UNDER_X).
export const LOOP_X = 4;
const CHEVRON = 10;
export const UNDER_X = LOOP_X + 3;
export const loopChevron = (l: Loop): Rect => ({ x: l.x + 1 - CHEVRON / 2, y: (l.top + l.bottom) / 2 - CHEVRON / 2, w: CHEVRON, h: CHEVRON });
const union = (bs: readonly Rect[]): Rect | null => {
  if (!bs.length) return null;
  const x = Math.min(...bs.map((b) => b.x)), y = Math.min(...bs.map((b) => b.y));
  return { x, y, w: Math.max(...bs.map((b) => b.x + b.w)) - x, h: Math.max(...bs.map((b) => b.y + b.h)) - y };
};
// The loop starts at the failed stamp of `from` (the Rework loop at the Rework pill, or at the failed Merge stamp when there
// is one). It ends at the crate at `to`. A cell without that mark gives the crate (with its hourglass) when it stands
// there, else the middle of the cell's group, else the middle of that row on the conveyor.
export function handBackLoop(g: Geometry, boxes: readonly LaneBox[], from: Station, to: Station, rework = false): Loop {
  const of = (s: Station, items: readonly LaneItem[]) => boxes.filter((b) => b.cell === s && items.includes(b.item));
  const cell = (s: Station): Rect => union(of(s, ["crate", "hourglass"])) ?? union(of(s, ["stamp", "stamp-pr", "skip", "approval", "hold", "merging", "rework"]))
    ?? { x: (g.laneW - g.track) / 2, y: bandTop(g, rowOf(s)) + g.bandH / 2, w: 0, h: 0 };
  const start = of(from, ["stamp"])[0] ?? (rework ? of("merge", ["rework"])[0] : undefined) ?? cell(from);
  const end = cell(to);
  return { x: LOOP_X, top: end.y + end.h / 2, topEnd: Math.max(LOOP_X, end.x), bottom: start.y + start.h / 2, bottomEnd: Math.max(LOOP_X, start.x) };
}

/* ---------- Lanes ---------- */

const step = (c: Crate) => (c.station === "shipped" ? STATIONS.length : STATIONS.indexOf(c.station));
const urgent = (c: Crate) => (c.waitsOnYou || c.agents.some((a) => a.status === "attention") ? 0 : 1);
// A crate nobody works on and nobody waits for: it can fold into the queue.
export const quiet = (c: Crate) => !c.waitsOnYou && !c.agents.length;

// Needs you first (a robot asking, or the crate held for you), then the crates a robot works on (newest first), then the
// rest: the furthest along, then the longest waiting there. Furthest first makes the quiet lanes a staircase.
export const laneOrder = (list: readonly Crate[]) => [...list].sort((a, b) => {
  const live = (c: Crate) => (urgent(c) === 0 || !c.agents.length ? 1 : 0);
  return urgent(a) - urgent(b) || live(a) - live(b) || (!live(a) ? b.since - a.since : step(b) - step(a) || a.since - b.since) || a.issue - b.issue;
});

// One lane per item on the line, in laneOrder. When they do not fit side by side, the quiet ones fold into the queue,
// drawn as one lane of piles at the end, unless the maintainer opened it (`expanded`). Shipped crates have no lane.
export function lanes(g: Geometry, crates: readonly Crate[], expanded: boolean): { lanes: Crate[]; queue: Crate[] } {
  const on = laneOrder(crates.filter((c) => c.station !== "shipped"));
  if (expanded || on.length <= g.fit) return { lanes: on, queue: [] };
  return { lanes: on.filter((c) => !quiet(c)), queue: on.filter(quiet) };
}

// The lanes of the live line: every item stays a lane (the strip scrolls sideways), so a lane with no agent shows its
// dispatch state and reason in its head instead of folding into the queue.
export const liveLanes = (g: Geometry, crates: readonly Crate[]) => lanes(g, crates, true);
// Whether a lane in view has no agent and so needs the taller head.
export const hasIdleHead = (crates: readonly Crate[]) => crates.some((c) => c.station !== "shipped" && !!c.idle);
// One concise state label for a lane head: the reason when present, otherwise the status.
export const idleLabel = (c: Crate): string | null => (c.idle ? c.idle.reason || c.idle.status : null);
// The full text of a lane's idle head: status, then reason when there is one.
export const idleText = (c: Crate): string | null => (c.idle ? [c.idle.status, c.idle.reason].filter(Boolean).join(": ") : null);

// The queue's piles: how many folded crates wait at each station.
export const queueCounts = (queue: readonly Crate[]) => STATIONS.map((s) => queue.filter((c) => c.station === s).length);

// A recorded zero-reviewer plan shows a Skip pill at the review station instead of a stamp: the plan skipped the
// review of that PR, so no reviewer ran for it and no stamp names it. A review stamp for the same PR (a review that
// ran) wins over the skip; a stamp of an earlier PR does not hide the later PR's skip.
export const skipAt = (c: Crate): NonNullable<Crate["reviewSkip"]> | null => {
  const skip = c.reviewSkip;
  return skip && !c.trail.some((t) => t.station === "review" && t.pr === skip.pr) ? skip : null;
};

// What a station row shows in a lane: its last stamp there and how often the crate passed it, or null.
export function stampAt(c: Crate, s: Station): { stamp: Stamp; index: number; visits: number } | null {
  let index = -1;
  let visits = 0;
  c.trail.forEach((t, i) => { if (t.station === s) { index = i; visits++; } });
  return index < 0 ? null : { stamp: c.trail[index], index, visits };
}
// How often the crate has been at its station, this time included (2 after a failed verify sent it back).
export const visitsNow = (c: Crate) => c.trail.filter((t) => t.station === c.station).length + 1;

// How a stamp looks. A review that found things is a warning (amber, exclamation), not a failure: its findings go back
// to the implementer. A failed verify is a failure (red, cross). A passed station is green with a check.
export function stampStyle(s: Pick<Stamp, "station" | "outcome">): { tone: "ok" | "warn" | "danger"; icon: "Check" | "TriangleAlert" | "X"; label: string } {
  if (s.outcome === "done") return { tone: "ok", icon: "Check", label: "done" };
  if (s.station === "review") return { tone: "warn", icon: "TriangleAlert", label: "findings" };
  return { tone: "danger", icon: "X", label: "failed" };
}

// The hand-back loop's color follows the stamp that sent the crate back: amber after review findings, red otherwise.
export const handBackTone = (from: Station): "warn" | "danger" => (from === "review" ? "warn" : "danger");

// The hand-backs: a failed stamp followed by the crate at an earlier station. Each is drawn as a loop up the lane.
export function handBacks(c: Crate): { from: Station; to: Station }[] {
  const out: { from: Station; to: Station }[] = [];
  c.trail.forEach((t, i) => {
    const after = c.trail[i + 1] as Stamp | undefined;
    const next = after ? after.station : c.station;
    if (t.outcome === "fail" && next !== "shipped" && STATIONS.indexOf(next) < STATIONS.indexOf(t.station)) out.push({ from: t.station, to: next });
  });
  return out;
}

// The approval mark for a crate at Approval or Merge: an icon, not a sentence. Awaiting approval is a raised hand,
// approved a check, rejected a cross. A decision has a line under the icon: `Supervisor` when the supervisor decided,
// else the approver's login. The accessible label keeps the full wording (`Supervisor approved by <login>`).
export type ApprovalMark = { kind: "awaiting" | "approved" | "rejected"; icon: "Hand" | "Check" | "X"; tone: "hazard" | "ok" | "danger"; under: string | null; a11y: string };
export function approvalMark(c: Crate): ApprovalMark | null {
  const a = c.approval;
  if (!a) return null;
  const a11y = a.by ? `${a.state} by ${a.by}` : a.state;
  const decided = /\bapproved$/i.test(a.state) ? "approved" : /\brejected$/i.test(a.state) ? "rejected" : null;
  if (!decided) return { kind: "awaiting", icon: "Hand", tone: "hazard", under: null, a11y };
  const under = a.actor === "supervisor" ? "Supervisor" : a.by;
  return decided === "approved"
    ? { kind: "approved", icon: "Check", tone: "ok", under, a11y }
    : { kind: "rejected", icon: "X", tone: "danger", under, a11y };
}

// Whether the crate shows the raised hand: held for the maintainer only while it waits at Approval. The projection also
// sets `waitsOnYou` at Merge (the engine merges, nobody holds the crate), and the lane order still reads that flag.
export const holdsForYou = (c: Crate): boolean => !!c.waitsOnYou && c.station === "approval";

// The rework loop for a crate with a recorded merge hand-back: the Rework pill
// in the Merge cell and a red loop from it to Implement (`handBackLoop`). A
// crate without `rework` has no loop.
export function reworkLoop(c: Crate): { from: Station; to: Station; text: string } | null {
  return c.rework ? { from: "merge", to: "implement", text: "Rework" } : null;
}

// The accessible label for a shipped crate on the bottom SHIP conveyor belt:
// identifies the task without color alone (`Merged` plus the issue and PR
// numbers, or `Merged PR <pr>` when the PR closed no linked issue).
export function shipLabel(issue: number | null, pr: number): string {
  return issue != null ? `Merged #${issue} PR ${pr}` : `Merged PR ${pr}`;
}

// Whether belt crates animate their entry and slot shift: a first frame, a
// backward scrub, or reduced motion lands all belt crates directly at their
// target slots without translation.
export function shipAnimates(o: { first: boolean; backward: boolean; reduceMotion: boolean }): boolean {
  return !(o.first || o.backward || o.reduceMotion);
}

// Tracks whether the latest replay navigation moved backward. Any forward
// navigation (scrub forward, Play, Next, or returning to live via Now) clears
// the backward flag so subsequent ShipBelt choreography animates normally.
export function shipBackwardAfter(action: "scrub-back" | "scrub-forward" | "play" | "next" | "now"): boolean {
  return action === "scrub-back";
}

// Every ShipCrate settles to full visibility and full seal scale on every
// frame, even when a fresh crate's entry animation was interrupted by a rapid
// next frame before it finished.
export function shipCrateSettleTargets(slotX: number): { x: number; opacity: number; sealScale: number } {
  return { x: slotX, opacity: 1, sealScale: 1 };
}

// The bottom SHIP conveyor belt renders a windowed slice of the most recent
// confirmed merges (newest first, left-to-right), with a trailing `+M earlier`
// chip when more merges exist in history.
export const SHIP_BELT_LIMIT = 20;
export const SHIP_BELT_PAD = 10;
export const SHIP_BELT_GAP = 10;
export const SHIP_OVERFLOW_W = 88;

export function shipCrateSize(compact: boolean): { w: number; h: number } {
  return compact ? { w: 52, h: 28 } : { w: 62, h: 32 };
}

export function shipBeltWindow(items: readonly ShipItem[], limit = SHIP_BELT_LIMIT): { shown: ShipItem[]; overflow: number } {
  const cap = Math.max(0, limit);
  return { shown: items.slice(0, cap), overflow: Math.max(0, items.length - cap) };
}

export function shipSlotX(index: number, compact: boolean): number {
  const { w } = shipCrateSize(compact);
  return SHIP_BELT_PAD + index * (w + SHIP_BELT_GAP);
}

export function shipBeltWidth(shownCount: number, overflow: number, compact: boolean): number {
  const { w } = shipCrateSize(compact);
  const cratesW = shownCount > 0 ? shownCount * w + (shownCount - 1) * SHIP_BELT_GAP : 0;
  const overflowW = overflow > 0 ? (shownCount > 0 ? SHIP_BELT_GAP : 0) + SHIP_OVERFLOW_W : 0;
  return SHIP_BELT_PAD * 2 + cratesW + overflowW;
}

/* ---------- Changes between two frames ---------- */

export type Arrivals = { crates: Set<number>; robots: Set<string>; stamps: Set<string>; left: Set<number>; ships: Set<number> };

// What is new against the earlier frame: crates new on the line, robots that just stepped onto a crate (`issue/agent`),
// stamps just set (`issue/index` in the trail), crates that just shipped (their lane leaves), and PRs newly added to
// `shipItems`. Nothing is new on the first frame.
export function arrivals(prev: LineData | null, next: LineData): Arrivals {
  if (!prev) return { crates: new Set(), robots: new Set(), stamps: new Set(), left: new Set(), ships: new Set() };
  const was = new Map(prev.crates.map((c) => [c.issue, c]));
  const rode = new Set(prev.crates.flatMap((c) => c.agents.map((a) => `${c.issue}/${a.id}`)));
  const prevShips = new Set((prev.shipItems ?? []).map((s) => s.pr));
  return {
    crates: new Set(next.crates.filter((c) => !was.has(c.issue)).map((c) => c.issue)),
    robots: new Set(next.crates.flatMap((c) => c.agents.filter((a) => !rode.has(`${c.issue}/${a.id}`)).map((a) => `${c.issue}/${a.id}`))),
    stamps: new Set(next.crates.flatMap((c) => c.trail.map((_, i) => `${c.issue}/${i}`).slice(was.get(c.issue)?.trail.length ?? c.trail.length))),
    left: new Set(next.crates.filter((c) => c.station === "shipped" && was.has(c.issue) && was.get(c.issue)!.station !== "shipped").map((c) => c.issue)),
    ships: new Set((next.shipItems ?? []).filter((s) => !prevShips.has(s.pr)).map((s) => s.pr)),
  };
}

// The robots drawn on a crate: presence runs on the whole crew, and of it a robot is drawn when it is among the `shown`
// ones (the first two from 4 agents) or is leaving (its exit fade). A robot that only moved into the +N chip is not drawn
// and does not fade.
export const drawnCrew = <T extends { key: string; leaving: boolean }>(crew: readonly T[], shown: readonly { id: string }[]): T[] => {
  const ids = new Set(shown.map((a) => a.id));
  return crew.filter((e) => e.leaving || ids.has(e.key));
};

/* ---------- Replay ---------- */

const two = (n: number) => String(n).padStart(2, "0");

// The replay track's events from the engine's: oldest first (a stable sort, so events at one time keep their order),
// `at` in epoch ms, `clock` the local HH:MM, `what` the engine's text. An event with an unreadable time is dropped.
export function replayEvents(events: readonly LineEvent[]): ReplayEvent[] {
  return events
    .map((e) => ({ at: Date.parse(e.at), what: e.text, kind: e.kind, issue: e.issue, pr: e.pr }))
    .filter((e) => !Number.isNaN(e.at))
    .sort((a, b) => a.at - b.at)
    .map((e) => { const d = new Date(e.at); return { ...e, clock: `${two(d.getHours())}:${two(d.getMinutes())}` }; });
}

// The time of the first event after `at`, or null at the last one.
export function nextEventAt(events: readonly ReplayEvent[], at: number): number | null {
  return events.find((e) => e.at > at)?.at ?? null;
}

// The index of the event whose stop is nearest to `fraction` of the track (0..1), or -1 with no events.
export function nearestEvent(x: readonly number[], fraction: number): number {
  let best = -1;
  x.forEach((f, i) => { if (best < 0 || Math.abs(f - fraction) < Math.abs(x[best] - fraction)) best = i; });
  return best;
}

// The track's ticks: events less than `minPx` apart on a track `width` px wide share one tick, so a busy day draws a
// bounded number of pressable ticks. A tick stands at its first event and jumps to its last; `count` is how many it holds.
export function trackTicks(x: readonly number[], width: number, minPx: number): { left: number; last: number; count: number }[] {
  const out: { left: number; last: number; count: number }[] = [];
  x.forEach((f, i) => {
    const t = out[out.length - 1];
    if (t && f * width - t.left < minPx) { t.last = i; t.count++; } else out.push({ left: f * width, last: i, count: 1 });
  });
  return out;
}

// When the live reads run again after `apm.line.changed` (client/AgentsTab.tsx). A read that is running may have started before
// the change, so a push that arrives meanwhile is kept and one more read follows when the running reads end. The feed says
// nothing about what changed while it was down: each time it becomes live after the first time, it counts as a push.
// Each method says whether to read now.
export type RefreshGate = { push(): boolean; setBusy(busy: boolean): boolean; live(): boolean };
export function refreshGate(): RefreshGate {
  let busy = false;
  let pending = false;
  let seenLive = false;
  const gate: RefreshGate = {
    push() {
      if (busy) { pending = true; return false; }
      return true;
    },
    setBusy(next) {
      busy = next;
      if (next || !pending) return false;
      pending = false;
      return true;
    },
    live() {
      const again = seenLive;
      seenLive = true;
      return again && gate.push();
    },
  };
  return gate;
}

// `refreshGate` bound to the query cache. "A read runs" is asked of the cache itself at each push, and again at each cache
// event, never from a render: a push that comes between the start of a read and the next render is still seen as a push
// during a read. `read()` starts the reads (refetch without cancelling the running ones).
export function lineRefresher(qc: QueryClient, queryKey: QueryKey, read: () => void) {
  const gate = refreshGate();
  const busy = () => qc.isFetching({ queryKey }) > 0;
  const stop = qc.getQueryCache().subscribe(() => { if (gate.setBusy(busy())) read(); });
  return {
    push() { const pending = gate.setBusy(busy()); if (gate.push() || pending) read(); },
    live() { const pending = gate.setBusy(busy()); if (gate.live() || pending) read(); },
    stop,
  };
}

// Frame reads for the replay (docs/design.md 10.5). A read takes seconds, so at most one runs at a time and nothing is
// queued: when it ends, the next read is for the newest time asked for, if that differs from the frame just shown.
// `idle()` drops what is wanted and ignores a read still in flight. A failed read is not retried; the next `want` reads.
// A `want(at, true)` (a drag of the scrubber) waits `debounceMs` for a newer one: times asked for within one window cause one
// read, for the newest time. Any other `want` (Play, Next, retry) reads at once and drops a pending wait, so a fast Play
// is never starved by the timer. The read that follows a read in flight is not delayed again.
export type FrameScheduler = { want(at: number, debounce?: boolean): void; idle(): void; stop(): void };
export type SchedulerTimers = { debounceMs?: number; setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (handle: unknown) => void };
export function frameScheduler<T>(read: (at: number) => Promise<T>, show: (at: number, frame: T) => void, fail: (error: unknown) => void, { debounceMs = 0, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }: SchedulerTimers = {}): FrameScheduler {
  let wanted: number | null = null;
  let shown: number | null = null;
  let busy = false;
  let gen = 0;
  let timer: unknown = null;
  const cancel = () => { if (timer !== null) { clearTimer(timer); timer = null; } };
  const pump = () => {
    if (busy || wanted === null || wanted === shown) return;
    const at = wanted;
    const mine = gen;
    busy = true;
    read(at).then(
      (frame) => { busy = false; if (mine !== gen) return pump(); shown = at; show(at, frame); pump(); },
      // A failure is reported only while it is the time still wanted; otherwise the newer time is read now.
      (e) => { busy = false; if (mine === gen && wanted === at) fail(e); else pump(); },
    );
  };
  return {
    want(at, debounce = false) {
      wanted = at;
      cancel();
      if (!debounce || debounceMs <= 0) { pump(); return; }
      timer = setTimer(() => { timer = null; pump(); }, debounceMs);
    },
    idle() { gen++; wanted = null; shown = null; cancel(); },
    stop() { gen++; wanted = null; cancel(); },
  };
}

// The index of the last event at or before `at`, or -1 before the first.
export function eventAt(events: readonly ReplayEvent[], at: number): number {
  let i = -1;
  for (let k = 0; k < events.length && events[k].at <= at; k++) i = k;
  return i;
}

// The Log's rows: the last twelve events up to `at`, newest first. The first row is the current event; none before the first event.
export function logRows<T extends ReplayEvent>(events: readonly T[], at: number): T[] {
  const i = eventAt(events, at);
  return events.slice(Math.max(0, i - 11), i + 1).reverse();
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

// The Agents tab shows one of two bodies (docs/design.md section 10): the full production line, or Lite, the Runs panel alone.
// The choice is kept while the page lives (a tab switch does not reset it); a first visit shows the full line.
export type AgentsMode = "full" | "lite";
export const AGENTS_MODE_KEY = "agents.mode";
export const DEFAULT_AGENTS_MODE: AgentsMode = "full";
export const AGENTS_MODES: readonly { value: AgentsMode; label: string }[] = [{ value: "full", label: "Full flow" }, { value: "lite", label: "Lite" }];
// What each mode reads, by the name of the read: the line queries and push, or the runs feeds and their pages. Only the mounted body opens its reads.
export const modeReads = (mode: AgentsMode): readonly string[] =>
  mode === "full"
    ? ["apm.line.at", "apm.line.events", "apm.line.changed", "apm.engine.status", "apm.runs", "apm.runtime"]
    : ["apm.engine.status", "apm.runs", "apm.runtime", "apm.runs.page", "apm.attention.page", "apm.run.get"];
// An open-run request shows its brief, and the brief is Lite's: the shell shows Lite while one waits.
export const effectiveMode = (mode: AgentsMode, openRun: unknown): AgentsMode => (openRun ? "lite" : mode);

// Agents › Lite registers how it reads its Runs sections again; the toolbar Refresh calls it (the line query is not mounted in Lite).
let liteRetry: (() => void) | null = null;
export const setLiteRetry = (fn: (() => void) | null) => { liteRetry = fn; };
export const retryLite = () => { liteRetry?.(); };
