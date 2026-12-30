// The follow-up list and report (docs/design.md section 12): the pure steps the view draws from the engine's follow-up
// rows. No React and no Node imports, so test/follow-ups-board.test.ts runs it. The board keeps no follow-up record of its
// own: every row, every time and every state comes from the For you feed, the live runs and the queue.
import { LIVE_RUN_STATES } from "../shared/cards.ts";
import { utcDay } from "../shared/helpers.mjs";
import type { FollowUpRef, FollowUpRow } from "../shared/panel.ts";
import type { MessageKey, Translate } from "./i18n/index.ts";

export type FollowUpReport = FollowUpRow["reports"][number];

// The same words in the row and in the report: Manual has no schedule, Off keeps one (design 12.2).
type ScheduleState = "manual" | "on" | "off";
export function scheduleState(f: Pick<FollowUpRow, "schedule" | "scheduleOn">): ScheduleState {
  if (!f.schedule) return "manual";
  return f.scheduleOn ? "on" : "off";
}
export const SCHEDULE_LABEL: Record<ScheduleState, MessageKey> = { manual: "followUp.schedule.manual", on: "followUp.schedule.on", off: "followUp.schedule.off" };

// The GitHub page of a report reference in the selected repository: /issues/ for an issue, /pull/ for a PR.
export const refUrl = (repo: string, ref: FollowUpRef): string => `https://github.com/${repo}/${ref.kind === "pr" ? "pull" : "issues"}/${ref.number}`;
export const REF_LABEL: Record<FollowUpRef["kind"], MessageKey> = { issue: "followUp.openIssue", pr: "followUp.openPr" };
// A report of format v2 hides each empty group. An entry of format v1, or one stored before v2, keeps its summary, changes and action
// with a None for an empty list or action.
// The engine stores v3 and v4 entries with the same structured parts, so every format from v2 on takes the v2 layout.
export const isV2Report = (r: FollowUpReport): boolean => (r.v ?? 1) >= 2;

// The details of a report (format v4) are long Markdown. Each of these steps works on text lines and skips fenced code.
const FENCE = /^\s{0,3}(```|~~~)/;
// Already a link or a bare URL (kept as is), or `#<n>` after a non-word character (the number to link).
const REF_OR_LINK = /(\[[^\]]*\]\([^)]*\)|<https?:[^>]*>|https?:\/\/\S+)|(^|[^\w&/#[])#(\d+)\b/g;
// A `#<n>` outside code becomes a link to the issue in the selected repository; GitHub redirects an issue URL to its PR.
export function linkRefs(text: string, repo: string): string {
  let fenced = false;
  return text.split("\n").map((line) => {
    if (FENCE.test(line)) { fenced = !fenced; return line; }
    if (fenced) return line;
    return line.split(/(`+[^`]*`+)/).map((part, i) => (i % 2 === 1 ? part : part.replace(REF_OR_LINK, (m, keep, pre, n) => (keep ? m : `${pre}[#${n}](https://github.com/${repo}/issues/${n})`)))).join("");
  }).join("\n");
}

// The details cut into parts: a GFM table is its own part, so the view can scroll a wide table in its own box.
type DetailsPart = { table: boolean; text: string };
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
export function splitTables(text: string): DetailsPart[] {
  if (!text) return [];
  const lines = text.split("\n");
  const parts: DetailsPart[] = [];
  let rest: string[] = [];
  const flush = () => { if (rest.length) parts.push({ table: false, text: rest.join("\n") }); rest = []; };
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (FENCE.test(lines[i])) fenced = !fenced;
    if (!fenced && lines[i].includes("|") && i + 1 < lines.length && lines[i + 1].includes("|") && TABLE_SEP.test(lines[i + 1])) {
      let end = i + 2;
      while (end < lines.length && lines[end].includes("|") && lines[end].trim() !== "") end++;
      flush();
      parts.push({ table: true, text: lines.slice(i, end).join("\n") });
      i = end - 1;
      continue;
    }
    rest.push(lines[i]);
  }
  flush();
  return parts;
}

// The status of a report as its tag says it.
const STATUS_LABEL: Record<string, MessageKey> = {
  "on-track": "followUp.status.onTrack", "needs-attention": "followUp.status.needsAttention", done: "followUp.status.done", unknown: "followUp.status.unknown",
};

// History keeps up to 20 reports (the engine's REPORTS_KEPT), newest first. The latest report is the first.
export const HISTORY_MAX = 20;
export const reportsNewestFirst = (f: Pick<FollowUpRow, "reports">): FollowUpReport[] =>
  [...f.reports].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, HISTORY_MAX);

// A compact feed row carries only the latest report; the history loads with `apm.follow-up.reports`. A row with more than one
// report came from an old server (or a full event) and already holds the history, so it needs no read. A row with no report
// has no history either: the server keeps the newest report when one exists.
export const needsHistoryLoad = (f: Pick<FollowUpRow, "reports">): boolean => f.reports.length === 1;
// The reports to show: the loaded history, plus the feed's own reports (the feed is newer than a read in flight, and wins on a
// shared `at`).
export function mergeHistory(feed: readonly FollowUpReport[], loaded: readonly FollowUpReport[] | null): FollowUpReport[] {
  if (!loaded) return [...feed];
  const feedAt = new Set(feed.map((r) => r.at));
  // The feed entry wins on a shared `at`, but a compact one has no details text: it keeps the text of the loaded entry.
  const loadedDetails = new Map(loaded.filter((r) => r.details).map((r) => [r.at, r.details]));
  return [...feed.map((r) => (r.details || !loadedDetails.has(r.at) ? r : { ...r, details: loadedDetails.get(r.at) ?? null })), ...loaded.filter((r) => !feedAt.has(r.at))];
}

// What the report view shows of the history for one load key (repo, id, latest report time, attempt): the feed's reports with the
// loaded ones, the loading flag, and the error. A load of another key (an older latest report) still shows while the new one runs.
export type HistoryLoaded = { repo: string; id: string; key: string; reports: FollowUpReport[] };
export function historyState(
  p: { repo: string; f: Pick<FollowUpRow, "id" | "reports">; key: string; loaded: HistoryLoaded | null; failed: { key: string; error: string } | null },
): { reports: FollowUpReport[]; loading: boolean; error: string | null } {
  const enabled = needsHistoryLoad(p.f);
  const own = p.loaded && p.loaded.repo === p.repo && p.loaded.id === p.f.id ? p.loaded : null;
  const error = enabled && p.failed && p.failed.key === p.key ? p.failed.error : null;
  return { reports: mergeHistory(p.f.reports, enabled ? own?.reports ?? null : null), loading: enabled && own?.key !== p.key && error === null, error };
}

// The skip label from the category of `lastSkip.reason` (design 12.2): the first part when the reason joins targets with `; `.
// The engine's wording (workflow/lib/engine/follow-ups.mjs): `no quota: …`, `paused: …`, `<target> paused: …`, `no provider`,
// and the already-queued reasons of the report queue. A reason of no known category has no label: the view shows its text.
type SkipKind = "noQuota" | "paused" | "alreadyQueued" | "noProvider";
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
type ReportRunState = "running" | "queued" | null;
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

// Date and time of a report or a due time, in the board zone (design 12.2). Undefined zone: the browser zone.
// `locale` is the board language tag; omitted, the runtime default applies.
export const whenText = (iso: string, timeZone?: string, locale?: string): string => new Date(iso).toLocaleString(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone });
export const clockText = (iso: string, timeZone?: string, locale?: string): string => new Date(iso).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", timeZone });

// Day-set and form helpers (design 12.2): expand engine schedule days, toggle individual days, apply Daily or Weekdays
// shortcuts, serialize 7 days as "daily" and 1..6 days in week order, format stored day sets, and validate time and subject.
export const FOLLOW_UP_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type FollowUpDay = (typeof FOLLOW_UP_DAYS)[number];
const WEEKDAYS: readonly FollowUpDay[] = ["mon", "tue", "wed", "thu", "fri"];
export const DEFAULT_SCHEDULE_TIME = "22:00";

export const DAY_LABEL: Record<FollowUpDay, MessageKey> = {
  mon: "followUp.day.mon", tue: "followUp.day.tue", wed: "followUp.day.wed", thu: "followUp.day.thu",
  fri: "followUp.day.fri", sat: "followUp.day.sat", sun: "followUp.day.sun",
};

export function expandDays(days: readonly string[] | null | undefined): FollowUpDay[] {
  if (!days?.length || days.some((d) => d.toLowerCase() === "daily")) return [...FOLLOW_UP_DAYS];
  const set = new Set(days.map((d) => d.toLowerCase()));
  return FOLLOW_UP_DAYS.filter((d) => set.has(d));
}

export function applyDayPreset(preset: "daily" | "weekdays"): FollowUpDay[] {
  return preset === "daily" ? [...FOLLOW_UP_DAYS] : [...WEEKDAYS];
}

export function toggleDay(selected: readonly FollowUpDay[], day: FollowUpDay): FollowUpDay[] {
  const set = new Set(selected);
  if (set.has(day)) set.delete(day);
  else set.add(day);
  return FOLLOW_UP_DAYS.filter((d) => set.has(d));
}

export function serializeDays(selected: readonly FollowUpDay[]): string | null {
  const set = new Set(selected);
  const ordered = FOLLOW_UP_DAYS.filter((d) => set.has(d));
  if (!ordered.length) return null;
  if (ordered.length === FOLLOW_UP_DAYS.length) return "daily";
  return ordered.join(",");
}

export function formatScheduleDays(days: readonly string[], t: Translate): string {
  const ordered = expandDays(days);
  if (ordered.length === FOLLOW_UP_DAYS.length) return t("followUp.days.daily");
  if (ordered.length === WEEKDAYS.length && WEEKDAYS.every((d, i) => ordered[i] === d)) return t("followUp.days.weekdays");
  return ordered.map((d) => t(DAY_LABEL[d])).join(t("followUp.days.separator"));
}

export function normalizeLocalTime(raw: string): string | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

export function parseSubjectNumber(raw: string): { ok: true; value: number | undefined } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  const clean = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  if (!/^[1-9]\d*$/.test(clean)) return { ok: false };
  const n = Number(clean);
  if (!Number.isSafeInteger(n)) return { ok: false };
  return { ok: true, value: n };
}

// Matches bin/cli.mjs checkArgs: option values starting with a CLI flag, or equal to `--`, are rejected by the CLI parser.
export const isCliFlagText = (raw: string): boolean => /^--[a-z]|^-[a-zA-Z]$|^--$/.test(raw.trim());

// The Edit sheet: hints are one per line and blank lines are dropped; an empty end date means no end date.
export const parseHintLines = (raw: string): string[] => raw.split("\n").map((l) => l.trim()).filter(Boolean);
// The hints to save. Untouched hints go back as stored: a stored hint can hold a line break (the kit only trims it), and
// splitting the joined text would turn it into two hints.
export const hintsToSend = (stored: readonly string[], typed: string | undefined): string[] => (typed === undefined ? [...stored] : parseHintLines(typed));

// The AI rewrite of the Edit sheet: a proposal is text only, held apart from the fields until Accept.
export type RewriteProposal = { question: string; hints: string[] };
// What the sheet's own checks say about a proposal: the question is required, and no value may look like a CLI flag (the same
// checks as a manual edit). `null` means the proposal can be accepted and saved.
export function proposalProblem(p: RewriteProposal): "questionRequired" | "flagPrefix" | null {
  if (!p.question.trim()) return "questionRequired";
  return isCliFlagText(p.question) || p.hints.some(isCliFlagText) ? "flagPrefix" : null;
}
// Accept puts the proposal into the typed draft of the sheet; Discard after Accept puts the draft values from before back (an
// untyped field has no draft value and shows the stored text again). Both leave the other fields of the draft as they are.
type QuestionHintsDraft = { question?: string; hints?: string };
export const acceptProposal = <D extends QuestionHintsDraft>(draft: D, p: RewriteProposal): D => ({ ...draft, question: p.question, hints: p.hints.join("\n") });
export function restoreDraft<D extends QuestionHintsDraft>(draft: D, before: QuestionHintsDraft): D {
  const { question: _question, hints: _hints, ...rest } = draft;
  return { ...rest, ...(before.question !== undefined ? { question: before.question } : {}), ...(before.hints !== undefined ? { hints: before.hints } : {}) } as D;
}
type DiffLine = { kind: "same" | "add" | "del"; text: string };
// A line diff of two texts (longest common subsequence). The proposal shows as the change against the current text.
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ kind: "same", text: a[i] }); i++; j++; }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push({ kind: "del", text: a[i++] });
    else out.push({ kind: "add", text: b[j++] });
  }
  while (i < a.length) out.push({ kind: "del", text: a[i++] });
  while (j < b.length) out.push({ kind: "add", text: b[j++] });
  return out;
}
export const diffChanged = (d: readonly DiffLine[]): boolean => d.some((l) => l.kind !== "same");

export function parseUntilDate(raw: string): { ok: true; value: string | null } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!m) return { ok: false };
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return utcDay(d) === trimmed ? { ok: true, value: trimmed } : { ok: false };
}

// Saving an edited schedule through `follow-up schedule <id> --at <HH:MM> --days <set>` always sets scheduleOn: true.
export const editScheduleTurnsOn = (f: Pick<FollowUpRow, "scheduleOn">): boolean => !f.scheduleOn;
