// The task brief's view model (docs/design.md 10.11): one item's timeline from `apm.line.brief` as rows the component
// draws, with the pressed run selected. Pure, so a test reads it without a screen.
import { isAgentRole, PROVIDER_COLOR, providerOf, ROLE_ICON, ROLE_LABEL, type AgentRole, type CardAgent } from "../shared/agents.ts";
import { FACTORY } from "./agents-line.ts";
import type { LineBrief, ShipItem } from "../shared/agents-line.ts";
import { LIVE_RUN_STATES } from "../shared/cards.ts";
import { age, canCancel, canHandOff, canRetry, clock, type HandoffTarget, type QueuedJob, type RunRow } from "../shared/panel.ts";
import { shortSha } from "../shared/helpers.mjs";
import type { MessageKey, useT } from "./i18n/index.ts";

type T = ReturnType<typeof useT>;
type Entry = LineBrief["entries"][number];

// The role's badge: the provider's color, and the role's icon. An unknown role or provider is neutral.
export type Badge = { color: string; icon: string; role: string };
export function badgeOf(role: string, provider: string | null): Badge {
  const known = isAgentRole(role);
  return { color: PROVIDER_COLOR[providerOf(provider)], icon: known ? ROLE_ICON[role as AgentRole] : "Info", role };
}

// A wait inside a node: quota or permission, drawn as one short dashed line. `label` is the full text for the accessible label.
export type BriefWait = { kind: "quota" | "permission"; text: string; label: string };

// The engine's badge: a neutral engine color and a cog. Every row the engine made (a hand-over, a merge step, a hand-back) wears it.
const ENGINE_BADGE: Badge = { color: FACTORY.steel, icon: "Cog", role: "engine" };
// The grays of the event badges (they were the neutral provider's shades per role).
export const OTHER = { planner: "#6E6E6E", implementer: "#777777", verifier: "#808080", reviewer: "#888888", setup: "#717171" };
// The badge of an event that is no run and not the engine's: a person or the supervisor, a hold, a close, a skipped review.
// A kind with no row here gets the plain info badge, so no row draws an empty circle.
const KIND_BADGE: Record<string, Badge> = {
  approval: { color: OTHER.verifier, icon: "Check", role: "approval" },
  "supervisor.approve": { color: OTHER.verifier, icon: "Eye", role: "supervisor" },
  "supervisor.escalate": { color: OTHER.verifier, icon: "Eye", role: "supervisor" },
  "supervisor.allow": { color: OTHER.verifier, icon: "Eye", role: "supervisor" },
  "supervisor.confine": { color: OTHER.verifier, icon: "Eye", role: "supervisor" },
  hold: { color: OTHER.reviewer, icon: "Hand", role: "hold" },
  "hold.cleared": { color: OTHER.reviewer, icon: "Play", role: "hold" },
  closed: { color: OTHER.planner, icon: "CircleX", role: "closed" },
  "review.skip": { color: OTHER.implementer, icon: "FastForward", role: "review" },
  fail: { color: OTHER.planner, icon: "CircleX", role: "fail" },
  merged: { color: FACTORY.merge, icon: "GitMerge", role: "merge" },
};
const REJECT_BADGE: Badge = { color: OTHER.verifier, icon: "CircleX", role: "approval" };
const FALLBACK_BADGE: Badge = { color: OTHER.setup, icon: "Info", role: "event" };

export type BriefRow =
  | { kind: "round"; round: number }
  | { kind: "gap"; text: string; label?: string }
  | {
    kind: "node"; key: string; at: string; time: string; badge: Badge; avatar: string | null; title: string; detail: string | null; label: string;
    fail: boolean; run: string | null; selected: boolean; waits: BriefWait[];
  };

// 45s, 12m, 3h 10m, 2d 4h.
export function span(t: T, ms: number): string {
  const m = Math.round(ms / 60_000);
  if (ms < 60_000) return t("brief.span.seconds", { count: Math.max(1, Math.round(ms / 1000)) });
  if (m < 60) return t("brief.span.minutes", { count: m });
  if (m < 1440) return m % 60 ? t("brief.span.hoursMinutes", { hours: Math.floor(m / 60), minutes: m % 60 }) : t("brief.span.hours", { hours: Math.floor(m / 60) });
  const hours = Math.floor((m % 1440) / 60);
  return hours ? t("brief.span.daysHours", { days: Math.floor(m / 1440), hours }) : t("brief.span.days", { days: Math.floor(m / 1440) });
}

const isRun = (e: Entry): e is Extract<Entry, { kind: "run" }> => e.kind === "run";

// The run the brief selects: the pressed run, even when the timeline does not list it (then no node is marked and the
// actions follow the pressed row alone); with no pressed run, the item's newest run.
export function selectedRun(brief: LineBrief, pressed: string | null): string | null {
  if (pressed) return pressed;
  return brief.entries.filter(isRun).at(-1)?.run ?? null;
}

type RunEntry = Extract<Entry, { kind: "run" }>;

const SLOT_ITEMS = 3; // a slot wait names this many busy items, then `+N`
const GAP_MIN_MS = 5 * 60_000; // a gap no wait explains shows from this length

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// A run's title in words. A fix run says what it fixes: the title of each cause, in the past and in the present.
// `reason` is the reason of the newest rework entry before the run (what a `rework` fix run fixes).
type FixTitle = { done: MessageKey; doing: MessageKey };
const FIX_REASON: Record<string, FixTitle> = {
  conflict: { done: "brief.title.fixedConflict", doing: "brief.title.fixingConflict" },
  "merge-refused": { done: "brief.title.fixedRefusedMerge", doing: "brief.title.fixingRefusedMerge" },
};
const FIX_MERGE_PROBLEM: FixTitle = { done: "brief.title.fixedMergeProblem", doing: "brief.title.fixingMergeProblem" };
const FIX_CAUSE: Record<string, FixTitle> = {
  "review-fix": { done: "brief.title.fixedReview", doing: "brief.title.fixingReview" },
  "verify-fix": { done: "brief.title.fixedVerify", doing: "brief.title.fixingVerify" },
};
// What a run says by its role and status; `who` is the role's name. A pair with no entry falls back to the role and the status.
const STATUS_TITLE: Record<string, (t: T, e: RunEntry, who: string) => string> = {
  "planner:planned": (t, _e, who) => t("brief.title.planned", { who }),
  "implementer:awaiting-approval": (t, e, who) => (e.pr ? t("brief.title.openedPr", { who, pr: e.pr }) : t("brief.title.handedOver", { who })),
  "implementer:design-review": (t, _e, who) => t("brief.title.designDraft", { who }),
  "implementer:split": (t, _e, who) => t("brief.title.split", { who }),
  "reviewer:reviewed": (t, e, who) => (e.findings ? t("brief.title.findings", { who, count: e.findings }) : t("brief.title.noFindings", { who })),
  "verifier:pass": (t, e, who) => (e.pr ? t("brief.title.passedPr", { who, pr: e.pr }) : t("brief.title.passedThePr", { who })),
  "verifier:fail": (t, e, who) => (e.pr ? t("brief.title.failedPr", { who, pr: e.pr }) : t("brief.title.failedThePr", { who })),
};
const ANY_STATUS_TITLE: Record<string, MessageKey> = { "needs-user": "brief.title.asksYou", failed: "brief.title.failed" };

// A failed or asking run says so before it says what it fixes. A fix run with no status that has not ended is still fixing.
function briefTitle(t: T, e: RunEntry, reason: string | null): string {
  const who = isAgentRole(e.role) ? ROLE_LABEL[e.role as AgentRole] : capital(e.role);
  if (e.status && ANY_STATUS_TITLE[e.status]) return t(ANY_STATUS_TITLE[e.status], { who });
  if (e.cause) {
    const fix = e.cause === "rework" ? (reason && FIX_REASON[reason]) || FIX_MERGE_PROBLEM : FIX_CAUSE[e.cause];
    return t(e.status || e.ended ? fix.done : fix.doing, { who });
  }
  const named = STATUS_TITLE[`${e.role}:${e.status}`];
  if (named) return named(t, e, who);
  if (e.status) return t("brief.title.status", { who, status: e.status });
  return e.ended ? t("brief.title.ended", { who }) : t("brief.title.working", { who });
}

// A run's detail line: its provider and model, the PR and the head it worked on (an older head says so), the note.
const runDetail = (t: T, e: RunEntry) =>
  [[e.provider, e.model].filter(Boolean).join(" · "), e.pr ? t("brief.detail.pr", { pr: e.pr }) : "", e.stale ? olderHead(t, e, "brief.detail.olderHead", "brief.detail.olderHeadNoSha") : shortSha(e.head), e.note ?? ""].filter(Boolean).join(" · ") || null;

// The older-head text of a run that read an older head: with the head's short sha when the run has one, else without.
const olderHead = (t: T, e: RunEntry, withHead: MessageKey, noHead: MessageKey) => (e.head ? t(withHead, { head: shortSha(e.head) }) : t(noHead));

// The line of a slot wait: how long, for which role, and the items that held the slots (the first few, then `+N`).
function slotWaitText(t: T, e: RunEntry, full: boolean): string {
  const { ms, busy } = e.slotWait!;
  const shown = full ? busy : busy.slice(0, SLOT_ITEMS);
  const items = shown.map((n) => `#${n}`).join(", ") + (busy.length > shown.length ? ` +${busy.length - shown.length}` : "");
  const values = { span: span(t, ms), role: e.role, items };
  if (!isAgentRole(e.role)) return t(busy.length ? "brief.wait.slotItems" : "brief.wait.slot", values);
  if (/^[aeiou]/.test(e.role)) return t(busy.length ? "brief.wait.roleSlotAnItems" : "brief.wait.roleSlotAn", values);
  return t(busy.length ? "brief.wait.roleSlotAItems" : "brief.wait.roleSlotA", values);
}

// Who answered, in the maintainer's words: the maintainer reads `you`.
const isYou = (by: string | null, me: string | null) => by === "maintainer" || (!!by && by === me);
const whoText = (t: T, by: string | null, me: string | null) => (isYou(by, me) ? t("brief.you") : by);
const ANSWER_VERB: Record<string, MessageKey> = { once: "brief.permission.once", always: "brief.permission.always", deny: "brief.permission.deny" };
const permissionText = (t: T, w: RunEntry["permissionWaits"][number], me: string | null): string => {
  const who = whoText(t, w.by, me);
  const verbKey = w.answer ? ANSWER_VERB[w.answer] : undefined;
  const verb = verbKey ? t(verbKey) : (w.answer ?? null);
  return [t("brief.permission.label"), w.waitMs != null ? span(t, w.waitMs) : t("brief.now"), who && verb ? t("brief.permission.by", { who, verb }) : null].filter(Boolean).join(" · ");
};

// The segment before a run: its slot wait, else a gap of at least 5 min that no maintainer wait explains.
function runGap(t: T, e: RunEntry, explained: boolean, prevEnd: number | null): BriefRow | null {
  if (e.slotWait) return { kind: "gap", text: slotWaitText(t, e, false), label: slotWaitText(t, e, true) };
  const ms = prevEnd === null ? 0 : Date.parse(e.at) - prevEnd;
  return !explained && ms >= GAP_MIN_MS ? { kind: "gap", text: t("brief.wait.gap", { span: span(t, ms) }) } : null;
}

const quotaWait = (t: T, w: RunEntry["quotaWaits"][number]): BriefWait => {
  const text = `${t("brief.quota")} · ${w.ms != null ? span(t, w.ms) : t("brief.now")}${w.pool ? ` · ${w.pool}` : ""}`;
  return { kind: "quota", text, label: text };
};

function runNode(t: T, e: RunEntry, i: number, c: { now: number; me: string | null; selected: string | null; reason: string | null; timeZone?: string }): BriefRow {
  const waits: BriefWait[] = [
    ...e.quotaWaits.map((w) => quotaWait(t, w)),
    ...e.permissionWaits.map((w): BriefWait => ({ kind: "permission", text: permissionText(t, w, c.me), label: `${permissionText(t, w, c.me)}${w.subject ? `: ${w.subject}` : ""}` })),
  ];
  const title = briefTitle(t, e, c.reason);
  const time = clock(e.at, c.now, t, c.timeZone);
  return {
    kind: "node", key: `${i}:${e.run}`, at: e.at, time, badge: badgeOf(e.role, e.provider), avatar: null, title, detail: runDetail(t, e),
    label: [time, title, e.stale ? olderHead(t, e, "brief.label.readOlderHead", "brief.label.readOlderHeadNoSha") : null, ...waits.map((w) => w.label)].filter(Boolean).join(", "),
    fail: e.status === "fail" || (e.role === "reviewer" && (e.findings ?? 0) > 0), run: e.run, selected: e.run === c.selected, waits,
  };
}

function eventBadge(e: Exclude<Entry, RunEntry>): Badge {
  if (e.kind === "approval" && e.outcome === "rejected") return REJECT_BADGE;
  if (e.kind === "approval" && e.role === "supervisor") return KIND_BADGE["supervisor.approve"];
  if (e.actor === "engine" && e.kind !== "merged") return ENGINE_BADGE;
  return KIND_BADGE[e.kind] ?? FALLBACK_BADGE;
}

// An approval row names who decided: the supervisor (by the actor, before any login, since the supervisor can share the
// maintainer's login), else `you` for the signed-in maintainer, else the login. `avatar` is that login, set only for a person
// who is not `you`; the row then draws their GitHub avatar.
function approvalWords(t: T, e: Exclude<Entry, RunEntry>, me: string | null): { title: string; avatar: string | null } {
  const rejected = e.outcome === "rejected";
  const pr = e.pr ? t("brief.detail.pr", { pr: e.pr }) : t("brief.thePr");
  if (e.role === "supervisor") return { title: t(rejected ? "brief.approval.supervisorRejected" : "brief.approval.supervisorApproved", { pr }), avatar: null };
  const by = e.by ?? null;
  if (!by) return { title: t(rejected ? "brief.approval.someoneRejected" : "brief.approval.someoneApproved", { pr }), avatar: null };
  if (isYou(by, me)) return { title: t(rejected ? "brief.approval.youRejected" : "brief.approval.youApproved", { pr }), avatar: null };
  // A login keeps its own case.
  return { title: t(rejected ? "brief.approval.personRejected" : "brief.approval.personApproved", { who: by, pr }), avatar: by };
}

// An item event: the engine's steps wear the engine badge (a merged PR the merge purple), the rest their kind's badge.
function eventNode(t: T, e: Exclude<Entry, RunEntry>, i: number, c: { now: number; me: string | null; timeZone?: string }): BriefRow {
  const time = clock(e.at, c.now, t, c.timeZone);
  const words = e.kind === "approval" ? approvalWords(t, e, c.me) : null;
  const title = words?.title ?? capital(e.text);
  return { kind: "node", key: `${i}:${e.kind}`, at: e.at, time, badge: eventBadge(e), avatar: words?.avatar ?? null, title, detail: null, label: `${time}, ${title}`, fail: e.kind === "fail", run: null, selected: false, waits: [] };
}

// The maintainer waits that ended at or before `at` and are not drawn yet: one gap row each (marked done).
function closedWaits(t: T, spans: { why: string; to: string | null; ms: number | null; done: boolean }[], at: string): BriefRow[] {
  const rows: BriefRow[] = [];
  for (const s of spans) {
    if (s.done || s.to === null || Date.parse(s.to) > Date.parse(at)) continue;
    s.done = true;
    rows.push({ kind: "gap", text: `${t(s.why === "pass" ? "brief.wait.approval" : "brief.wait.answer")}${s.ms != null ? ` · ${span(t, s.ms)}` : ""}` });
  }
  return rows;
}

// `me`: the maintainer's login, so an answer by them reads `you`. `timeZone`: the zone of the clocks (undefined: the browser zone).
export function briefView(t: T, brief: LineBrief, pressed: string | null, now: number, who: { me?: string | null; timeZone?: string } = {}): { rows: BriefRow[]; selected: string | null } {
  const { me = null, timeZone } = who;
  const selected = selectedRun(brief, pressed);
  const rows: BriefRow[] = [];
  // A maintainer wait ends when the next entry starts: its gap sits before the first entry at or after its end.
  const spans = brief.durations.maintainerWait.spans.map((s) => ({ ...s, done: false }));
  let round: number | null = null;
  let prevEnd: number | null = null;
  let reason: string | null = null; // the reason of the newest rework entry so far
  for (const [i, e] of brief.entries.entries()) {
    const waited = closedWaits(t, spans, e.at);
    rows.push(...waited);
    const explained = waited.length > 0;
    if (round !== null && e.round !== round) rows.push({ kind: "round", round: e.round });
    round = e.round;
    if (isRun(e)) {
      const wait = runGap(t, e, explained, prevEnd);
      if (wait) rows.push(wait);
      rows.push(runNode(t, e, i, { now, me, selected, reason, timeZone }));
      prevEnd = Math.max(prevEnd ?? -Infinity, Date.parse(e.ended ?? e.reported ?? e.at));
    } else {
      rows.push(eventNode(t, e, i, { now, me, timeZone }));
      if (e.kind === "rework" && e.reason) reason = e.reason;
      prevEnd = Math.max(prevEnd ?? -Infinity, Date.parse(e.at));
    }
  }
  for (const s of spans) if (!s.done && s.to === null) rows.push({ kind: "gap", text: t("brief.wait.waitingForYou", { time: clock(s.from, now, t, timeZone) }) });
  return { rows, selected };
}

// Which actions show: only the selected run's, only while its state allows them. `row` is the selected run's row from the
// runs feed (never another run of the timeline); `selected` is the run the brief selects, and a row of another run gets nothing.
export type BriefActions = { retry: boolean; handOff: boolean; cancel: boolean; open: boolean };
export function briefActions(row: RunRow | null, selected: string | null): BriefActions {
  if (!row || row.run !== selected) return { retry: false, handOff: false, cancel: false, open: false };
  return { retry: canRetry(row), handOff: canHandOff(row), cancel: canCancel(row), open: !!row.agentId };
}

// The run's age for the brief headline, or null when the run has no start or admit time.
export function headlineAge(r: RunRow, now: number, t: T): string | null {
  const at = r.times.started ?? r.times.admitted ?? null;
  if (at === null) return null;
  const ts = typeof at === "number" ? at : Date.parse(at);
  return Number.isFinite(ts) ? age(ts, now, t) : null;
}

// The brief's headline in two lines: who and when first, then the run's meta (provider, model, attempt, run id).
export function headlineText(t: T, r: RunRow, startedBy: string, ageText: string | null): { who: string; meta: string } {
  return {
    who: ageText === null ? t("brief.headline.started", { by: startedBy }) : t("brief.headline.startedAgo", { by: startedBy, age: ageText }),
    meta: [t("brief.headline.run", { run: r.run }), [r.provider, r.model].filter(Boolean).join(" · "), t("brief.headline.attempt", { attempt: r.attempt })].filter(Boolean).join(" · "),
  };
}

// The Hand off line: the pool, and the reset time when there is one.
export const handOffText = (t: T, pool: string, resets: string | null): string => (resets ? t("brief.handOff.waitingResets", { pool, resets }) : t("brief.handOff.waiting", { pool }));

// The Hand off line of a stale-credentials run: usage shows the pool available, the turn was refused for quota; the command clears it.
export const staleCredentialsText = (t: T, pool: string, provider: string): string => t("brief.handOff.stale", { pool, provider });

// Selects the queued implementer entry for `issue` when it carries handoff targets and no active or suspended
// implementer run owns the issue. Returns null once an implementer run starts or a suspended run handles handoff.
export function queuedHandoffOf(
  issue: number | null,
  queued: readonly QueuedJob[] | null | undefined,
  runs: readonly RunRow[] | null | undefined,
): QueuedJob | null {
  if (issue == null || !queued?.length) return null;
  const owned = (runs ?? []).some(
    (r) => r.role === "implementer" && r.ref?.issue === issue && ((LIVE_RUN_STATES as readonly string[]).includes(r.state) || r.state === "suspended"),
  );
  if (owned) return null;
  return queued.find((j) => j.role === "implementer" && j.issue === issue && Array.isArray(j.handoff)) ?? null;
}

// Formats the wait reason of a queued implementer whose pinned provider cannot take work.
export function queuedWaitText(t: T, job: QueuedJob, now: number, timeZone?: string): string {
  const provider = job.provider ?? t("brief.handOff.itsProvider");
  const reasons = job.reasons ?? [];
  const hasDropped = reasons.some((r) => /not in the active profile/i.test(r));
  const hasPaused = reasons.some((r) => /paused/i.test(r));
  const hasQuota = Boolean(job.resetsAt) || reasons.some((r) => /^quota:|out of quota/i.test(r));
  const parts: string[] = [];
  if (hasDropped) parts.push(t("brief.handOff.waitingDropped", { provider }));
  if (hasPaused) parts.push(t("brief.handOff.waitingPaused", { provider }));
  if (hasQuota) parts.push(handOffText(t, provider, job.resetsAt ? clock(job.resetsAt, now, t, timeZone) : null));
  if (parts.length) return parts.join(" · ");
  if (reasons[0]) return t("brief.handOff.waitingReason", { provider, reason: reasons[0] });
  return handOffText(t, provider, null);
}

// Formats a handoff target button label, distinguishing paused targets from quota-exhausted ones.
export function handOffTargetLabel(t: T, to: HandoffTarget): string {
  if (to.available) return t("brief.handOff.to", { target: to.target });
  if (to.detail && /^paused:/i.test(to.detail)) return t("brief.handOff.toPaused", { target: to.target });
  return t("brief.handOff.toNoQuota", { target: to.target });
}

// A compact `apm.runs` row has no delivery detail (`source` and the errors stay; `checked`, `evidence` and `denials` go).
// The brief reads the whole run with `apm.run.get` and draws its delivery and denials from that record, as the engine's panel
// row shows them (workflow/lib/engine/panel.mjs `slimRun`). While the record loads, or when the read fails, the feed row stands.
// A row built from a run record (a deep link) or read from a page (`apm.runs.page`, `apm.attention.page`) already has the
// delivery detail: its `delivery.evidence` key is there, null or a list. A compact feed row has no such key. The brief reads the
// record again only for a row without it.
export const carriesDiagnostics = (row: RunRow): boolean => !!row.delivery && "evidence" in row.delivery;
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
export function withDiagnostics(row: RunRow, record: Record<string, unknown> | null | undefined): RunRow {
  if (!record) return row;
  const d = record.delivery && typeof record.delivery === "object" ? record.delivery as Record<string, unknown> : null;
  const denials = Array.isArray(record.denials) && record.denials.length ? record.denials as NonNullable<RunRow["denials"]> : null;
  const delivery: RunRow["delivery"] = d ? {
    source: text(d.source), checked: d.checked ?? null, lastError: text(d.lastError),
    publishError: text(d.publishError) ?? text((d.published as { stateError?: unknown } | null | undefined)?.stateError),
    evidence: Array.isArray(d.evidence) ? d.evidence as NonNullable<NonNullable<RunRow["delivery"]>["evidence"]> : null,
  } : row.delivery;
  return { ...row, delivery, denials };
}

// A run with no issue (a setup run) has no item to read: the sheet shows the single run's events.
export const briefIssue = (row: RunRow | null): number | null => row?.ref?.issue ?? null;

// What the brief opens on. `issue` is the item to read (null: a run with no item, shown alone); `run` is the run it selects
// (null: the item's newest); `row` is that run's row in the runs feed, null when the feed does not hold it (an old run, or
// an issue opened by number): the brief then draws the timeline from the run id alone and offers no action. `sub` is the
// headline's text when there is no row.
export type BriefTarget = { issue: number | null; title: string; run: string | null; row: RunRow | null; sub: string | null };

// The Runs row.
export const rowBrief = (row: RunRow, title: string): BriefTarget => ({ issue: briefIssue(row), title, run: row.run, row, sub: null });

// A robot: its own run, found in the feed by run id (or by Paseo agent id for an older engine that sends no run id).
export function robotBrief(agent: CardAgent, issue: number | null, title: string, runs: RunRow[] | null): BriefTarget {
  const id = agent.run ?? agent.id;
  const row = runs?.find((r) => r.run === id || (!agent.run && r.agentId === id)) ?? null;
  // An older engine sends no `run`, and a robot with a Paseo agent (`open` set) has that agent's id in `id`: with no row
  // its run is unknown, not the agent id. With no Paseo agent, `id` is the run id.
  return { issue, title, run: row?.run ?? agent.run ?? (agent.open ? null : agent.id), row, sub: [agent.role, agent.provider, agent.model].filter(Boolean).join(" · ") };
}

// A crate: its item, with the run of its newest live robot selected, or none (the brief then selects the newest run).
export function crateBrief(crate: { issue: number; title: string; agents: CardAgent[] }, runs: RunRow[] | null): BriefTarget {
  const title = `#${crate.issue} ${crate.title}`.trim();
  const newest = [...crate.agents].sort((a, b) => Date.parse(b.since ?? "") - Date.parse(a.since ?? "") || 0)[0];
  const t = newest ? robotBrief(newest, crate.issue, title, runs) : { issue: crate.issue, title, run: null, row: null, sub: null };
  return { ...t, issue: crate.issue, title };
}

// The footer's Issue history: the brief of an issue the maintainer typed, which may be on the line or long closed. It reads
// the same `apm.line.brief` as a crate of that issue, selects the issue's newest run, and offers no run action.
export const issueBrief = (issue: number): BriefTarget => ({ issue, title: `#${issue}`, run: null, row: null, sub: null });

// A shipped crate on the bottom SHIP belt: opens the task brief for its linked issue, or null when the PR closed no issue.
export function shipBrief(item: ShipItem, runs: RunRow[] | null): BriefTarget | null {
  if (item.issue === null) return null;
  return crateBrief({ issue: item.issue, title: item.title, agents: [] }, runs);
}
