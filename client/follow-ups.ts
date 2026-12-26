// The follow-up list and report (docs/design.md section 12): the pure steps the view draws from the engine's follow-up
// rows. No React and no Node imports, so test/follow-ups-board.test.ts runs it. The board keeps no follow-up record of its
// own: every row, every time and every state comes from the For you feed, the live runs and the queue.
import { LIVE_RUN_STATES } from "../shared/cards.ts";
import type { FollowUpRow } from "../shared/panel.ts";
import type { MessageKey, Translate } from "./i18n/index.ts";

export type FollowUpReport = FollowUpRow["reports"][number];

// The same words in the row and in the report: Manual has no schedule, Off keeps one (design 12.2).
export type ScheduleState = "manual" | "on" | "off";
export function scheduleState(f: Pick<FollowUpRow, "schedule" | "scheduleOn">): ScheduleState {
  if (!f.schedule) return "manual";
  return f.scheduleOn ? "on" : "off";
}
export const SCHEDULE_LABEL: Record<ScheduleState, MessageKey> = { manual: "followUp.schedule.manual", on: "followUp.schedule.on", off: "followUp.schedule.off" };

// The status of a report as its tag says it.
export const STATUS_LABEL: Record<string, MessageKey> = {
  "on-track": "followUp.status.onTrack", "needs-attention": "followUp.status.needsAttention", done: "followUp.status.done", unknown: "followUp.status.unknown",
};

// History keeps up to 20 reports (the engine's REPORTS_KEPT), newest first. The latest report is the first.
export const HISTORY_MAX = 20;
export const reportsNewestFirst = (f: Pick<FollowUpRow, "reports">): FollowUpReport[] =>
  [...f.reports].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, HISTORY_MAX);

// The skip label from the category of `lastSkip.reason` (design 12.2): the first part when the reason joins targets with `; `.
// The engine's wording (workflow/lib/engine/follow-ups.mjs): `no quota: …`, `paused: …`, `<target> paused: …`, `no provider`,
// and the already-queued reasons of the report queue. A reason of no known category has no label: the view shows its text.
export type SkipKind = "noQuota" | "paused" | "alreadyQueued" | "noProvider";
export const SKIP_LABEL: Record<SkipKind, MessageKey> = {
  noQuota: "followUp.skip.noQuota", paused: "followUp.skip.paused", alreadyQueued: "followUp.skip.alreadyQueued", noProvider: "followUp.skip.noProvider",
};
export function skipKind(reason: string): SkipKind | null {
  const first = reason.split("; ")[0].trim();
  if (/^no quota\b/.test(first)) return "noQuota";
  if (/^(\S+ )?paused:/.test(first)) return "paused";
  if (/^a (job|run) for \S+ is already (queued|live)\b/.test(first)) return "alreadyQueued";
  if (first === "no provider") return "noProvider";
  return null;
}

// Running or Queued from the live runs and the queue; the Report now button is disabled on that item. `refused` is the
// engine's own answer (a job or a live run for the item exists, `queued: false`): it shows Queued until a feed says more.
export type ReportRunState = "running" | "queued" | null;
type RunLike = { role: string; state: string; ref?: { followUp?: string | null } | null };
type QueuedLike = { role: string | null; followUp?: string | null };
export function reportRunState(id: string, runs: readonly RunLike[] | null | undefined, queued: readonly QueuedLike[] | null | undefined, refused = false): ReportRunState {
  if ((runs ?? []).some((r) => r.role === "follow-up" && r.ref?.followUp === id && (LIVE_RUN_STATES as readonly string[]).includes(r.state))) return "running";
  if ((queued ?? []).some((q) => q.role === "follow-up" && q.followUp === id)) return "queued";
  return refused ? "queued" : null;
}

// The next report time of one row: nothing without an active schedule; Paused during a pause (the engine keeps each stored
// time); Due now when the stored time passed (after Resume all, or between the time and the next tick); else the time.
export type NextShown = { kind: "none" } | { kind: "paused" } | { kind: "due" } | { kind: "at"; at: string };
export function nextShown(f: Pick<FollowUpRow, "schedule" | "scheduleOn" | "nextReportAt">, paused: boolean, now: number): NextShown {
  if (!f.schedule || !f.scheduleOn) return { kind: "none" };
  if (paused) return { kind: "paused" };
  if (!f.nextReportAt) return { kind: "none" };
  return Date.parse(f.nextReportAt) <= now ? { kind: "due" } : { kind: "at", at: f.nextReportAt };
}

// The latest report of a row, or null when it has none.
export const latestReport = (f: Pick<FollowUpRow, "reports">): FollowUpReport | null => reportsNewestFirst(f)[0] ?? null;

// The row the report pane shows: the selected one while it exists, else the first row (the list order is the engine's).
export const selectedRow = (rows: readonly FollowUpRow[], id: string | null): FollowUpRow | null => rows.find((r) => r.id === id) ?? rows[0] ?? null;

// The key of the Needs you card of a follow-up report (shared/for-you.mjs classifyFollowUps): `f:<id>:<report time>`.
export const followUpCardKey = (id: string, at: string) => `f:${id}:${at}`;

// The card an open of this row's report takes out of Needs you, or null when it has none: the latest report needs the
// maintainer (needs-attention or done) and came after `seenAt` (the same test as the classifier).
export function unseenCardKey(f: Pick<FollowUpRow, "id" | "reports" | "seenAt">): string | null {
  const last = latestReport(f);
  if (!last || (last.status !== "needs-attention" && last.status !== "done")) return null;
  const seen = f.seenAt ? Date.parse(f.seenAt) : NaN;
  if (Number.isFinite(seen) && !(Date.parse(last.at) > seen)) return null;
  return followUpCardKey(f.id, last.at);
}

// The words of a report status; a status the board does not know shows as the engine wrote it.
export const statusText = (status: string, t: Translate): string => (STATUS_LABEL[status] ? t(STATUS_LABEL[status]) : status);

// Local date and time of a report or a due time (design 12.2 uses local days and time).
export const whenText = (iso: string): string => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
export const clockText = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
