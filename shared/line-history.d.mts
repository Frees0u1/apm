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
export type LineProjection = { meta: { v: number; files: unknown[] }; runs: { path: string; row?: Record<string, unknown> | null; rows?: (Record<string, unknown> | null)[] }[]; events: { path: string; rows: { digest: string; event: Record<string, unknown> }[] }[] };
export type ShardIndex = {
  issues: (string | number)[];
  prs: (string | number)[];
  runs: (string | number)[];
  open: (string | number)[];
  latest: number | null;
  links: { path: string; pr: string | number; issue: string | number }[];
  supervisor: { agent?: { t: number; digest: string }; mode?: { t: number; digest: string } };
};
export type ShardEntry = { key: string; files: unknown[]; name: string; checksum: string; index?: ShardIndex };
export type LineManifest = { meta: { v: number; shards: ShardEntry[] }; checksum: string };
export type LoadProjectionResult =
  | { status: "valid"; cache: LineProjection; manifest: LineManifest }
  | { status: "invalid" | "newer" | "old" | "missing-shard" };
export const STATIONS: string[];
export const PROJECTION_VERSION: number;
export const RUN_KEYS: string[];
export const EVENT_KEYS: string[];
export const HOLD_KEYS: string[];
export const RUN_PATH: RegExp;
export const RUN_ARCHIVE_PATH: RegExp;
export function shardKeyOf(rel: string): string | null;
export function groupOrder(a: string | { path: string }, b: string | { path: string }): number;
export function checkProjection(cache: unknown, digest: (text: string) => string): "valid" | "newer" | "invalid";
export function checkShard(body: unknown, digest: (text: string) => string): "valid" | "newer" | "invalid";
export function checkManifest(manifest: unknown, digest: (text: string) => string): "valid" | "newer" | "old" | "invalid";
export function loadManifest(manifestText: string, digest: (text: string) => string): { status: "valid"; manifest: LineManifest } | { status: "invalid" | "newer" | "old" };
export function parseShard(raw: unknown, entry: ShardEntry, digest: (text: string) => string, options?: { verify?: boolean }):(LineProjection & { checksum: string }) | null;
export function loadProjection(manifestText: string, readShard: (name: string) => string | null | undefined, digest: (text: string) => string): LoadProjectionResult;
export function projectionSource(cache: LineProjection, today?: () => string): Omit<LineSource, "snapshot">;
export function lineAt(state: LineSource, t: string | number): unknown;
export function lineEvents(state: LineSource, filter?: { since?: string | null; until?: string | null; issue?: number | null; sinceMerge?: number | null }): unknown;
export function lineBrief(state: LineSource, filter: { issue: number }): unknown;
