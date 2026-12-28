export const TAB_OPENS_DIR: string;
export const KEEP_DAYS: number;
export const MAX_PER_DAY: number;
export const TAB_LABELS: string[];

export type TabOpenPart = { name: string; ms: number | null; status: "ok" | "error" | "stalled" | "cached" | "pending" };
// `serverMs`: the time the board server used for a read (set by the server, null when unknown; absent in a record of an older board).
export type TabOpenRpc = TabOpenPart & { serverMs?: number | null };
export type StoredTabOpen = {
  tab: string;
  mode: "full" | "lite" | null;
  repo: string;
  cold: boolean;
  first: "kept" | "live";
  totalMs: number;
  lastDataMs: number;
  renderMs: number;
  rpcs: TabOpenRpc[];
  subs: TabOpenPart[];
  // Set by the server when it stores the record.
  at?: string;
};
export type TabOpenSummary = {
  count: number;
  tabs: { tab: string; count: number; p50Ms: number; p90Ms: number; serverP50Ms: number | null; serverP90Ms: number | null; serverOpens: number; cold: number; warm: number; kept: number; live: number }[];
};

export function dayFile(ms: number): string;
export function expiredDays(names: string[], nowMs: number): string[];
export function firstDayFile(sinceMs: number): string;
export function isDayFile(name: string): boolean;
export function tabOpenLags(raw: unknown): (number | undefined)[];
export function sanitizeTabOpen(raw: unknown, repo: string): StoredTabOpen | null;
export function summarizeTabOpens(records: StoredTabOpen[]): TabOpenSummary;
