// Types for shared/line-history.mjs. The results are the JSON of `apm-flow engine line` (validated by shared/agents-line.ts).
export type LineSource = {
  events(filter?: { since?: string | number | null; run?: string | null; kind?: string | null }): Record<string, unknown>[];
  runs(): Record<string, unknown>[];
  range(): { from: string | null; to: string };
  // True when the events and runs never change under this source: the reads keep its fold (the projection source).
  immutable?: boolean;
  snapshot?(): { issues?: { number: number; title?: string }[]; prs?: { number: number; title?: string }[] } | null;
  // The retained review record of one PR ({ planned, why }), or null when it is missing or unreadable. The fold reads it
  // only for a `review.planned` event without its own reason, to tell a recorded zero-reviewer plan from an unknown one.
  reviewOf?(pr: number): { planned: number; why: string } | null;
};
export type LineProjection = { meta: { v: number; files: unknown[] }; runs: { path: string; row: Record<string, unknown> | null }[]; events: { path: string; rows: { digest: string; event: Record<string, unknown> }[] }[] };
export const STATIONS: string[];
export const PROJECTION_VERSION: number;
export const RUN_KEYS: string[];
export const EVENT_KEYS: string[];
export const HOLD_KEYS: string[];
export const RUN_PATH: RegExp;
export function checkProjection(cache: unknown, digest: (text: string) => string): "valid" | "newer" | "invalid";
export function projectionSource(cache: LineProjection, today?: () => string): Omit<LineSource, "snapshot">;
export function lineAt(state: LineSource, t: string | number): unknown;
export function lineEvents(state: LineSource, filter?: { since?: string | null; until?: string | null; issue?: number | null; sinceMerge?: number | null }): unknown;
export function lineBrief(state: LineSource, filter: { issue: number }): unknown;
