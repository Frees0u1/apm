// The Agents tab as a production line (docs/design.md section 10), seen from above: six station rows
// (plan, implement, review, verify, approval, merge), crossed by one conveyor lane per work item. An item's crate runs down its
// lane through the stations, the robot of each agent working on it stands on the crate, and every station the crate
// passed keeps a stamp, so a lane read top to bottom is the item's lifecycle and its hand-offs between roles. Pure:
// sizes, where a crate stands, the order of the lanes and the queue, the hand-backs, what is new between two reads and
// when the live line reads again, so the view only animates between places this module computes, and the tests cover them.
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { STATIONS, type Crate, type LineData, type ShipItem, type Station, type Stamp } from "../shared/agents-line.ts";
import { visibleAgents } from "../shared/agents.ts";
import type { MessageKey } from "./i18n/catalogs/en.ts";
import { robotBox } from "./robot-geometry.ts";
import { FEELS } from "./motion-tokens.ts";

type Translate = (key: MessageKey, values?: Record<string, string | number>) => string;

// The line's data types and their schemas live in shared/agents-line.ts (the board RPCs parse with them).
export { STATIONS };
export type { Crate, EngineHead, LineData, ShipItem, Stamp, Station, StationState, Tone } from "../shared/agents-line.ts";
export const STATION_LABEL: Record<Station, MessageKey> = {
  plan: "agents.station.plan",
  implement: "agents.station.implement",
  review: "agents.station.review",
  verify: "agents.station.verify",
  approval: "agents.station.approval",
  merge: "agents.station.merge",
};

// The factory floor: dark steel, a hazard yellow for what needs you, kraft crates.
export const FACTORY = {
  floor: "#13151a", floorAlt: "#171a20", panel: "#1d2127", plate: "#282d35", edge: "#3b414b", text: "#eef0f3", muted: "#a3aab4",
  belt: "#0a0b0d", tread: "#343a42", roller: "#4c525c", steel: "#6e7580",
  hazard: "#f2b705", ok: "#3ddc84", warn: "#ffb020", danger: "#ff6a5f", merge: "#8957e5", mergeEdge: "#4c2889", mergeInk: "#ffffff",
  crate: "#b8854e", crateEdge: "#7a5330", crateInk: "#2a1d10", sticker: "#efe6d2",
};

/* ---------- The robots on the line ---------- */

// The robot itself (drawing, inks, box, badge, bob phase) is shared: client/robot-geometry.ts and client/Robot.tsx.
// The width of `n` robots side by side on a crate whose riders row is `h` px tall.
export const robotsW = (h: number, n: number) => { const b = robotBox(h); return n > 0 ? b.w + (n - 1) * b.step : 0; };
// The height of a robot box in the control booth (the booth row keeps its height).
export const BOOTH_ROBOT_H = 38;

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

/* ---------- Issue history and full screen ---------- */

// The issue number a maintainer typed in the footer's Issue history field: a positive safe integer, else null. Blank,
// zero, negative, fractional, malformed and unsafe values give null without any RPC, so the footer shows its own message.
export function parseIssueInput(text: string): number | null {
  const t = text.trim();
  if (!/^[1-9]\d*$/.test(t)) return null;
  const n = Number(t);
  if (!Number.isSafeInteger(n)) return null;
  return n;
}

// Full screen (docs/design.md 10.2): on only while the Agents view is shown and no page (Settings, the APM configuration) covers it.
export const agentsFullOn = (full: boolean, view: string, panelOpen: boolean) => full && view === "agents" && !panelOpen;
// Where the Board is: a change of view, page or repository ends full screen (a repository switch remounts the tab with another line).
export const agentsFullPlace = (view: string, panel: string | null, repo: string) => `${view}|${panel}|${repo}`;
// Escape leaves full screen only when nothing of the tab is open on top of it: a sheet closes on that key first.
export const escapeLeavesFull = (o: { full: boolean; sheetOpen: boolean; key: string }) => o.full && !o.sheetOpen && o.key === "Escape";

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

// Whether the merge card (the loading mark) shows: a crate at Merge with an active merge attempt (`Crate.merge`) or a place
// in the live merge queue (`Crate.queue`, merging or not). A crate that only waits at Merge, in no queue, shows none.
export const mergeRuns = (c: Pick<Crate, "merge" | "station"> & Partial<Pick<Crate, "queue">>): boolean => (!!c.merge || !!c.queue) && c.station === "merge";
// Whether the card says `Merging` (an attempt runs or the queue entry merges now); else it says `Queued`.
export const mergesNow = (c: Pick<Crate, "merge" | "queue">): boolean => !!c.merge || !!c.queue?.merging;
// Whether a crate that left the line wraps up and drops into the ship belt: only a crate that just shipped, and not under
// reduced motion (`shipAnimates`), which places it at once.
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
// The queue place `#N` stands on the left edge at the foot, where `×N` stands on the right (a crate at Merge has no run, so no
// quota hourglass beside it).
export const chipDy = (g: Geometry) => ({ more: -10, visits: g.crateH - CHIP + CHIP_FOOT, queue: g.crateH - CHIP + CHIP_FOOT, hourglass: Math.round((g.crateH - CHIP) / 2) });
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

// What a lane draws, as the view reads it from a crate (`laneDraw`): the stamps (with their PR and how often the crate
// passed), the Skip pill, the Approval mark, the hold tag, the Merging card, the Rework pill, and the crate with its robots
// and chips.
export type LaneDraw = {
  station: Station | "shipped"; stamps: readonly { station: Station; pr: boolean; visits: number }[]; skip: boolean; approval: { under: boolean } | null;
  hold: boolean; merging: boolean; rework: boolean; robots: number; more: boolean; visits: number; paused: boolean;
  // The merge card: `now` says `Merging` (else `Queued`), `strong` is the first crate of the queue; `place` is the queue place
  // for the `#N` chip (null: none). Absent: the card of a crate with only `Crate.merge`, drawn plain.
  mergeCard?: { now: boolean; strong: boolean; place: number | null };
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
type Marks = Omit<LaneDraw, "station" | "robots" | "more" | "visits" | "paused" | "mergeCard">;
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

export type LaneItem = "stamp" | "stamp-pr" | "stamp-visits" | "skip" | "approval" | "approval-under" | "hold" | "merging" | "rework" | "robots" | "crate" | "chip-more" | "chip-visits" | "chip-queue" | "hourglass";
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
    if (d.mergeCard?.place != null) out.push({ item: "chip-queue", cell, ...chipBox(anchor, "left", dy.queue) });
    if (d.paused) out.push({ item: "hourglass", cell, ...chipBox(anchor, "left", dy.hourglass) });
  }
  return out;
}

// What a lane draws for crate `c` with its marks placed for the crate at `station` (the view places the marks of the
// crate's own station where the crate settled) and `robots` robots drawn on it. The stamps leave out the station the
// crate is at (`c.station`), also while the crate glides there from `station`: the one stamp set the view draws and the
// loops reach.
export function laneDraw(c: Crate, station: Station | "shipped", robots: number): LaneDraw {
  const approval = c.approval;
  const approvalDecided = approval ? /\bapproved$/i.test(approval.state) || /\brejected$/i.test(approval.state) : false;
  const approvalUnder = approvalDecided && (approval!.actor === "supervisor" || !!approval!.by);
  const merging = mergeRuns(c);
  return {
    station,
    stamps: STATIONS.flatMap((s) => { const st = s === c.station ? null : stampAt(c, s); return st ? [{ station: s, pr: !!st.stamp.pr, visits: st.visits }] : []; }),
    skip: !!skipAt(c), approval: approval ? { under: approvalUnder } : null, hold: holdsForYou(c) && !approval, merging, rework: !!reworkLoop(c),
    robots, more: visibleAgents(c.agents).hidden.length > 0, visits: c.station === "shipped" ? 1 : visitsNow(c), paused: !!c.paused,
    ...(merging ? { mergeCard: { now: mergesNow(c), strong: !!c.queue?.first, place: c.queue?.position ?? null } } : null),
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
// is one). It ends at the crate at `to`. A cell without that mark gives the crate (with its hourglass or queue chip, which
// stand out of its left edge) when it stands there, else the middle of the cell's group, else the middle of that row on the conveyor.
export function handBackLoop(g: Geometry, boxes: readonly LaneBox[], from: Station, to: Station, rework = false): Loop {
  const of = (s: Station, items: readonly LaneItem[]) => boxes.filter((b) => b.cell === s && items.includes(b.item));
  const cell = (s: Station): Rect => union(of(s, ["crate", "hourglass", "chip-queue"])) ?? union(of(s, ["stamp", "stamp-pr", "skip", "approval", "hold", "merging", "rework"]))
    ?? { x: (g.laneW - g.track) / 2, y: bandTop(g, rowOf(s)) + g.bandH / 2, w: 0, h: 0 };
  const start = of(from, ["stamp"])[0] ?? (rework ? of("merge", ["rework"])[0] : undefined) ?? cell(from);
  const end = cell(to);
  return { x: LOOP_X, top: end.y + end.h / 2, topEnd: Math.max(LOOP_X, end.x), bottom: start.y + start.h / 2, bottomEnd: Math.max(LOOP_X, start.x) };
}

/* ---------- Lanes ---------- */

// What the issues list says of an issue, for the lane state: its state label, whether it is a tracker (a split parent with a
// `breakdown`, or an epic: its children carry the work) and its place in the Tasks dispatch order (Ready and Backlog only).
export type LaneIssue = { state: string | null; tracker: boolean; place: number | null };
type LaneGroup = "progress" | "plan" | "planned";
type LaneTier = 1 | 2 | 3;
type LaneStateOf = { group: LaneGroup | null; step: number; tier: LaneTier; label: MessageKey | null };

const MERGE_STEP = STATIONS.indexOf("merge");
const IMPLEMENT_STEP = STATIONS.indexOf("implement");
// The head word key of a planned lane. The head of a lane with no agent says it in place of the tier word.
export const WAITING_FOR_DISPATCH: MessageKey = "agents.lane.waitingForDispatch";

// The one state model of a lane (docs/design.md 10.3). The facts, and the one that wins when two disagree:
//   1. a shipped crate has no lane (it wins over all);
//   2. a live agent on the crate: the item is work now, so a tracker with a live agent stays a lane;
//   3. the issue state and the tracker mark (`issue`) decide the group; while `issue` is undefined (the issues list has not
//      answered, or the issue is not in it) the crate's marks decide;
//   4. the crate's station decides the step: rework with no merge attempt and no queue place counts as Implement, and the merge
//      queue counts as Merge;
//   5. the runtime facts decide the tier: 1 working (an agent that is not paused, or a merge that runs now), 2 waiting for a
//      resource (a paused run, a queue place that does not merge now, or an idle `queued` reason), 3 nothing to do now.
// `label` is the head word of a lane with no agent (null with an agent or at tier 1: the robot shows the state).
const stepOf = (c: Crate): number => {
  if (c.station === "shipped") return STATIONS.length;
  if (c.rework && !c.merge && !c.queue) return IMPLEMENT_STEP;
  return c.station === "merge" || c.queue ? MERGE_STEP : STATIONS.indexOf(c.station);
};
const tierOf = (c: Crate): LaneTier => {
  if ((c.agents.length && !c.paused) || mergesNow(c)) return 1;
  return c.paused || (c.queue && !c.queue.merging) || c.idle?.queued ? 2 : 3;
};
// Nothing has started at Implement: no implement stamp, no agent, no PR. With the issue known it must also wait in a queue column.
const isPlanned = (c: Crate, issue?: LaneIssue): boolean => {
  const unstarted = c.station === "implement" && !c.prs.length && !c.agents.length && !c.trail.some((t) => t.station === "implement");
  return unstarted && (!issue || issue.state === "Ready" || issue.state === "Backlog");
};
const tierWord = (c: Crate, issue: LaneIssue | undefined, tier: LaneTier): MessageKey => {
  if (tier === 2) return "agents.lane.queued";
  if (issue?.state === "Blocked") return "agents.lane.blocked";
  return c.waitsOnYou || c.idle?.waitsOnYou ? "agents.lane.waitsOnYou" : "agents.lane.idle";
};
export function laneState(c: Crate, issue?: LaneIssue): LaneStateOf {
  const step = stepOf(c);
  const tier = tierOf(c);
  const none = { group: null, step, tier, label: null };
  if (c.station === "shipped" || (issue?.tracker && !c.agents.length)) return none;
  let group: LaneGroup = "progress";
  if (c.station === "plan") group = "plan";
  else if (isPlanned(c, issue)) group = "planned";
  let label: MessageKey | null = null;
  if (!c.agents.length && group === "planned") label = WAITING_FOR_DISPATCH;
  else if (!c.agents.length && tier !== 1) label = tierWord(c, issue, tier);
  return { group, step, tier, label };
}

// The lanes in three groups, left to right: `progress` (Implement and after: the furthest step first, then the tier, then the
// lower issue number), `plan` (at Plan: the tier, then the issue number) and `planned` (waiting for dispatch, in the Tasks
// dispatch order: the place of the issue, then the issue number when the places are unknown). Needing you does not set the order
// (the hold tag and the raised hand stay on the lane). Shipped crates and trackers have no lane.
// The place of a planned crate while its issue has none: every crate has the same place, so the issue number orders them.
const MAX_PLACE = Number.MAX_SAFE_INTEGER;
type LaneGroups = { progress: Crate[]; plan: Crate[]; planned: Crate[] };
export function laneGroups(crates: readonly Crate[], issues?: ReadonlyMap<number, LaneIssue>): LaneGroups {
  const out: LaneGroups = { progress: [], plan: [], planned: [] };
  const state = new Map<Crate, LaneStateOf>();
  for (const c of crates) {
    const s = laneState(c, issues?.get(c.issue));
    state.set(c, s);
    if (s.group) out[s.group].push(c);
  }
  const of = (c: Crate) => state.get(c)!;
  const place = (c: Crate) => issues?.get(c.issue)?.place ?? MAX_PLACE;
  out.progress.sort((a, b) => of(b).step - of(a).step || of(a).tier - of(b).tier || a.issue - b.issue);
  out.plan.sort((a, b) => of(a).tier - of(b).tier || a.issue - b.issue);
  out.planned.sort((a, b) => place(a) - place(b) || a.issue - b.issue);
  return out;
}

// What the lanes read of the issues list: per issue its state, its tracker mark and, for the Ready issues, then the Backlog ones,
// the place in the Tasks dispatch order (the order the list already has; the server puts both queue columns in dispatch order,
// `orderQueueColumns`). Other states have no place.
export const laneIssues = (issues: readonly { number: number; state: string | null; breakdown?: unknown; epic?: unknown }[] | undefined): Map<number, LaneIssue> => {
  const out = new Map<number, LaneIssue>();
  let place = 0;
  for (const state of ["Ready", "Backlog"]) for (const i of issues ?? []) if (i.state === state) out.set(i.number, { state, tracker: !!i.breakdown || !!i.epic, place: place++ });
  for (const i of issues ?? []) if (!out.has(i.number)) out.set(i.number, { state: i.state, tracker: !!i.breakdown || !!i.epic, place: null });
  return out;
};

// Where the lanes of the strip stand (x from the strip's left). The progress and Plan lanes come first, one `laneW` each. The
// planned area follows at the right end: its toggle is PLANNED_W wide (it holds the count and is a 40 px touch target), and the
// planned lanes stand after it only while the area is open, so a collapsed area takes no lane width. `lanes`: the lanes drawn,
// in order; `toggleX`: the toggle's left (null: no planned crate, no area); `width`: the strip's content width.
export const PLANNED_W = 40;
export function laneSlots(groups: LaneGroups, laneW: number, open: boolean): { lanes: Crate[]; x: Map<number, number>; toggleX: number | null; width: number } {
  const head = [...groups.progress, ...groups.plan];
  const toggleX = groups.planned.length ? head.length * laneW : null;
  const lanes = open && toggleX !== null ? [...head, ...groups.planned] : head;
  const x = new Map<number, number>(head.map((c, i) => [c.issue, i * laneW]));
  if (open && toggleX !== null) groups.planned.forEach((c, i) => x.set(c.issue, toggleX + PLANNED_W + i * laneW));
  const end = toggleX === null ? head.length * laneW : toggleX + PLANNED_W + (open ? groups.planned.length * laneW : 0);
  return { lanes, x, toggleX, width: Math.max(end, laneW) };
}

// The lanes of the live line: one per item on the line, the three groups of `laneGroups` in order. Every item stays a lane (the
// strip scrolls sideways), so a lane with no agent shows its dispatch state and reason in its head. Shipped crates have no lane.
export const liveLanes = (crates: readonly Crate[], issues?: ReadonlyMap<number, LaneIssue>): Crate[] => { const g = laneGroups(crates, issues); return [...g.progress, ...g.plan, ...g.planned]; };
// Whether a lane in view has no agent and so needs the taller head.
export const hasIdleHead = (crates: readonly Crate[]) => crates.some((c) => c.station !== "shipped" && !!c.idle);
// One concise state label for a lane head: the reason when present, otherwise the status.
export const idleLabel = (c: Crate): string | null => (c.idle ? c.idle.reason || c.idle.status : null);
// The full text of a lane's idle head: status, then reason when there is one.
export const idleText = (c: Crate): string | null => (c.idle ? [c.idle.status, c.idle.reason].filter(Boolean).join(": ") : null);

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
export function stampStyle(s: Pick<Stamp, "station" | "outcome">): { tone: "ok" | "warn" | "danger"; icon: "Check" | "TriangleAlert" | "X"; labelKey: MessageKey } {
  if (s.outcome === "done") return { tone: "ok", icon: "Check", labelKey: "agents.stamp.done" };
  if (s.station === "review") return { tone: "warn", icon: "TriangleAlert", labelKey: "agents.stamp.findings" };
  return { tone: "danger", icon: "X", labelKey: "agents.stamp.failed" };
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
export function approvalMark(c: Crate, t: Translate): ApprovalMark | null {
  const a = c.approval;
  if (!a) return null;
  const a11y = a.by ? t("agents.approval.by", { state: a.state, by: a.by }) : a.state;
  const decided = /\bapproved$/i.test(a.state) ? "approved" : /\brejected$/i.test(a.state) ? "rejected" : null;
  if (!decided) return { kind: "awaiting", icon: "Hand", tone: "hazard", under: null, a11y };
  const under = a.actor === "supervisor" ? t("common.supervisor") : a.by;
  return decided === "approved"
    ? { kind: "approved", icon: "Check", tone: "ok", under, a11y }
    : { kind: "rejected", icon: "X", tone: "danger", under, a11y };
}

// Whether the crate shows the raised hand: held for the maintainer only while it waits at Approval. The projection also
// sets `waitsOnYou` at Merge (the engine merges, nobody holds the crate).
export const holdsForYou = (c: Crate): boolean => !!c.waitsOnYou && c.station === "approval";

// The rework loop for a crate with a recorded merge hand-back: the Rework pill
// in the Merge cell and a red loop from it to Implement (`handBackLoop`). A
// crate without `rework` has no loop.
export function reworkLoop(c: Crate): { from: Station; to: Station; textKey: MessageKey } | null {
  return c.rework ? { from: "merge", to: "implement", textKey: "agents.rework.label" } : null;
}

// The accessible label for a shipped crate on the bottom SHIP conveyor belt:
// identifies the task without color alone (`Merged` plus the issue and PR
// numbers, or `Merged PR <pr>` when the PR closed no linked issue).
export function shipLabel(issue: number | null, pr: number, t: Translate): string {
  return issue != null ? t("agents.ship.mergedIssue", { issue, pr }) : t("agents.ship.mergedPr", { pr });
}

// Whether belt crates animate their entry and slot shift: reduced motion lands
// all belt crates directly at their target slots without translation.
export function shipAnimates(o: { reduceMotion: boolean }): boolean {
  return !o.reduceMotion;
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

export type Arrivals = { crates: Set<number>; robots: Set<string>; stamps: Set<string>; left: Set<number>; ships: Set<number>; planned: Set<number> };

// What is new against the earlier frame: crates new on the line, robots that just stepped onto a crate (`issue/agent`),
// stamps just set (`issue/index` in the trail), crates that just shipped (their lane leaves), PRs newly added to
// `shipItems`, and crates that just finished Plan into the planned group (`planned`, by the lane state of `laneGroups`).
// Nothing is new on the first frame.
export function arrivals(prev: LineData | null, next: LineData, issues?: ReadonlyMap<number, LaneIssue>): Arrivals {
  if (!prev) return { crates: new Set(), robots: new Set(), stamps: new Set(), left: new Set(), ships: new Set(), planned: new Set() };
  const was = new Map(prev.crates.map((c) => [c.issue, c]));
  const rode = new Set(prev.crates.flatMap((c) => c.agents.map((a) => `${c.issue}/${a.id}`)));
  const prevShips = new Set((prev.shipItems ?? []).map((s) => s.pr));
  return {
    crates: new Set(next.crates.filter((c) => !was.has(c.issue)).map((c) => c.issue)),
    robots: new Set(next.crates.flatMap((c) => c.agents.filter((a) => !rode.has(`${c.issue}/${a.id}`)).map((a) => `${c.issue}/${a.id}`))),
    stamps: new Set(next.crates.flatMap((c) => c.trail.map((_, i) => `${c.issue}/${i}`).slice(was.get(c.issue)?.trail.length ?? c.trail.length))),
    left: new Set(next.crates.filter((c) => c.station === "shipped" && was.has(c.issue) && was.get(c.issue)!.station !== "shipped").map((c) => c.issue)),
    ships: new Set((next.shipItems ?? []).filter((s) => !prevShips.has(s.pr)).map((s) => s.pr)),
    planned: new Set(next.crates.filter((c) => was.get(c.issue)?.station === "plan" && laneState(c, issues?.get(c.issue)).group === "planned").map((c) => c.issue)),
  };
}

/* ---------- Lane exits ---------- */

// A shipping crate wraps (`snap`), then drops (`flow`, the slowest drop). The belt crate enters, the lane exits and the lanes to its
// right start to close the gap when that time is over.
export const SHIP_DROP_MS = FEELS.snap.ms + FEELS.flow.ms;
// The time of a crate's drop to its new row: `flow` for more than one row, else `glide`. A shipping crate always takes `flow`,
// so its drop ends at SHIP_DROP_MS whatever the distance, and the lane exit, the gap close and the belt crate share one clock.
export const dropMs = (farther: boolean, ships: boolean): number => FEELS[farther || ships ? "flow" : "glide"].ms;
// How far a shipped lane moves left while it fades out.
export const SHIP_EXIT_SHIFT = 28;

// Where a lane that leaves the line goes, as the `x` it ends at and its `opacity`; null: no exit, the lane is gone at once (or,
// for a planned lane in an open area, it is drawn there and glides to its slot). A shipped lane moves left and fades. A lane that
// finished Plan moves to the planned toggle and fades while the area is collapsed. Reduced motion: no exit at all.
export function laneExit(kind: "ship" | "planned", fromX: number, o: { toggleX: number | null; open: boolean; reduceMotion: boolean }): { x: number; opacity: number } | null {
  if (o.reduceMotion) return null;
  if (kind === "ship") return { x: fromX - SHIP_EXIT_SHIFT, opacity: 0 };
  return o.open || o.toggleX === null ? null : { x: o.toggleX, opacity: 0 };
}

// How long a lane at `x` holds its glide in a frame where lanes ship from the `leaveXs`: the lanes right of a shipping lane wait
// for the drop, so the gap closes together with the exit. Other reorders do not wait.
export const shiftHoldMs = (x: number, leaveXs: readonly number[]): number => (leaveXs.some((l) => x >= l) ? SHIP_DROP_MS : 0);

// The robots drawn on a crate: presence runs on the whole crew, and of it a robot is drawn when it is among the `shown`
// ones (the first two from 4 agents) or is leaving (its exit fade). A robot that only moved into the +N chip is not drawn
// and does not fade.
export const drawnCrew = <T extends { key: string; leaving: boolean }>(crew: readonly T[], shown: readonly { id: string }[]): T[] => {
  const ids = new Set(shown.map((a) => a.id));
  return crew.filter((e) => e.leaving || ids.has(e.key));
};

/* ---------- Live refresh ---------- */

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

// The Agents tab shows one of two bodies (docs/design.md section 10): the full production line, or Lite, the Runs panel alone.
// The choice is kept while the page lives (a tab switch does not reset it); a first visit shows the full line.
export type AgentsMode = "full" | "lite";
export const AGENTS_MODE_KEY = "agents.mode";
export const DEFAULT_AGENTS_MODE: AgentsMode = "full";
export const AGENTS_MODES: readonly { value: AgentsMode; labelKey: MessageKey }[] = [{ value: "full", labelKey: "agents.mode.full" }, { value: "lite", labelKey: "agents.mode.lite" }];
// What each mode reads, by the name of the read: the line queries and push, or the runs feeds and their pages. Only the mounted body opens its reads.
export const modeReads = (mode: AgentsMode): readonly string[] =>
  mode === "full"
    ? ["apm.line.at", "apm.line.changed", "apm.engine.status", "apm.runs", "apm.runtime", "apm.issues"]
    : ["apm.engine.status", "apm.runs", "apm.runtime", "apm.runs.page", "apm.attention.page", "apm.run.get"];
// An open-run request shows its brief, and the brief is Lite's: the shell shows Lite while one waits.
export const effectiveMode = (mode: AgentsMode, openRun: unknown): AgentsMode => (openRun ? "lite" : mode);

// Agents › Lite registers how it reads its Runs sections again; the toolbar Refresh calls it (the line query is not mounted in Lite).
let liteRetry: (() => void) | null = null;
export const setLiteRetry = (fn: (() => void) | null) => { liteRetry = fn; };
export const retryLite = () => { liteRetry?.(); };
