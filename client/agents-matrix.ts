// The Agents tab's matrix (docs/design.md section 10) as plain data: rows are agent roles, columns the work (an issue
// and its PRs), a cell the agents of that role on that column. Pure, so the tests and the screenshot fixtures share it.
import { statusRank, type AgentRole, type CardAgent } from "../shared/agents.ts";

// The roles bound to an item always get a row, so the grid never jumps; setup works for the repository and gets a row
// only while it has an agent (in the engine column). The overseer has no row: the engine header names it.
export const MATRIX_ROLES: readonly AgentRole[] = ["planner", "implementer", "reviewer", "verifier"];

export type MatrixColumn = { key: string; kind: "issue" | "pr"; number: number };
// One issue and its PRs, in the order they were opened. `parent` is the issue it was split from.
// `activity` is the newest run event on the group (ms), `attention` whether an agent on it needs input.
export type MatrixGroup = {
  issue: number; title: string; parent: { number: number; title: string } | null; columns: MatrixColumn[]; activity: number; attention: boolean;
};
// `paused`: the agent's run waits for quota.
export type MatrixCell = { role: AgentRole; column: string; agents: CardAgent[]; paused?: boolean };
export type Tone = "ok" | "warn" | "danger" | "muted";
// What the engine does for one role, in two or three words, and its slots (`2 of 3`). `agents` are the role's agents
// that work for the repository rather than an item (setup), drawn in the engine column.
export type EngineRow = { role: AgentRole; word: string; slots: string | null; tone: Tone; agents?: CardAgent[] };
export type EngineHead = { word: string; tone: Tone; facts: string[] };
export type MatrixData = { groups: MatrixGroup[]; cells: MatrixCell[]; engine: { head: EngineHead; rows: EngineRow[] } };
export type ReplayEvent = { at: number; clock: string; what: string };

export function matrixRows(engine: readonly EngineRow[]): AgentRole[] {
  return engine.some((r) => r.role === "setup" && r.agents?.length) ? [...MATRIX_ROLES, "setup"] : [...MATRIX_ROLES];
}

// Items where no role has an agent fold into one trailing column, so 30+ items stay readable: the matrix shows the
// work that has agents, and the quiet rest is one press away.
export function splitQuiet(groups: readonly MatrixGroup[], cells: readonly MatrixCell[]): { busy: MatrixGroup[]; quiet: MatrixGroup[] } {
  const staffed = new Set(cells.filter((c) => c.agents.length).map((c) => c.column));
  const busy: MatrixGroup[] = [];
  const quiet: MatrixGroup[] = [];
  for (const g of groups) (g.columns.some((col) => staffed.has(col.key)) ? busy : quiet).push(g);
  return { busy, quiet };
}

// Groups with an agent that needs input first, then the newest activity first. The children of a split issue stay
// together under their parent, at the place of the busiest child.
export function orderGroups(groups: readonly MatrixGroup[]): MatrixGroup[] {
  const buckets = new Map<number, MatrixGroup[]>();
  for (const g of groups) {
    const k = g.parent?.number ?? g.issue;
    buckets.set(k, [...(buckets.get(k) ?? []), g]);
  }
  const byRank = (a: { attention: boolean; activity: number }, b: { attention: boolean; activity: number }) =>
    Number(b.attention) - Number(a.attention) || b.activity - a.activity;
  return [...buckets.values()]
    .map((list) => {
      const inner = [...list].sort(byRank);
      return { inner, attention: inner.some((g) => g.attention), activity: Math.max(...inner.map((g) => g.activity)) };
    })
    .sort(byRank)
    .flatMap((b) => b.inner);
}

// The agents of one cell, needs input first; up to 2 shown, from 3 the first one and a +N.
export function cellShown(list: readonly CardAgent[]): { shown: CardAgent[]; more: number } {
  const sorted = [...list].sort((a, b) => statusRank(a) - statusRank(b));
  return sorted.length > 2 ? { shown: sorted.slice(0, 1), more: sorted.length - 1 } : { shown: sorted, more: 0 };
}

// The index of the last event at or before `at`, or -1 before the first.
export function eventAt(events: readonly ReplayEvent[], at: number): number {
  let i = -1;
  for (let k = 0; k < events.length && events[k].at <= at; k++) i = k;
  return i;
}

// Where each event sits on the scrubber (0..1), "now" at 1. A gap longer than `cap` takes only `cap` of track and is
// drawn broken, so a quiet night does not push the day's events into a corner. `broken[i]` is the segment after event i.
export function trackStops(events: readonly ReplayEvent[], now: number, cap: number): { x: number[]; broken: boolean[] } {
  if (!events.length) return { x: [], broken: [] };
  const ends = [...events.map((e) => e.at), Math.max(now, events[events.length - 1].at)];
  const gaps = ends.slice(1).map((t, i) => t - ends[i]);
  const spans = gaps.map((g) => Math.min(g, cap));
  const total = spans.reduce((s, g) => s + g, 0) || 1;
  const x: number[] = [];
  let run = 0;
  for (let i = 0; i < events.length; i++) {
    x.push(run / total);
    run += spans[i];
  }
  return { x, broken: gaps.map((g) => g > cap) };
}

// The agents that are in `next` and were not in `prev`: the ones whose avatar enters. None on the first frame.
export function freshIds(prev: readonly MatrixCell[] | null, next: readonly MatrixCell[]): Set<string> {
  if (!prev) return new Set();
  const had = new Set(prev.flatMap((c) => c.agents.map((a) => `${c.column}/${a.id}`)));
  return new Set(next.flatMap((c) => c.agents.filter((a) => !had.has(`${c.column}/${a.id}`)).map((a) => a.id)));
}
