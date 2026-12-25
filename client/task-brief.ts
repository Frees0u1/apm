// The task brief's view model (docs/design.md 10.11): one item's timeline from `apm.line.brief` as rows the component
// draws, with the pressed run selected. Pure, so a test reads it without a screen.
import { isAgentRole, PROVIDER_COLOR, providerOf, ROLE_ICON, ROLE_LABEL, type AgentRole, type CardAgent } from "../shared/agents.ts";
import { FACTORY } from "./agents-line.ts";
import type { LineBrief, ShipItem } from "../shared/agents-line.ts";
import { canCancel, canHandOff, canRetry, clock, type RunRow } from "../shared/panel.ts";
import { shortSha } from "../shared/helpers.mjs";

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
export function span(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
  return `${Math.floor(m / 1440)}d${Math.floor((m % 1440) / 60) ? ` ${Math.floor((m % 1440) / 60)}h` : ""}`;
}

const isRun = (e: Entry): e is Extract<Entry, { kind: "run" }> => e.kind === "run";

// The run the brief selects: the pressed run, even when the timeline does not list it (then no node is marked and the
// actions follow the pressed row alone); with no pressed run, the item's newest run.
export function selectedRun(brief: LineBrief, pressed: string | null): string | null {
  if (pressed) return pressed;
  return brief.entries.filter(isRun).at(-1)?.run ?? null;
}

type RunEntry = Extract<Entry, { kind: "run" }>;

const FIX_REASON: Record<string, string> = { conflict: "the conflict", "merge-refused": "the refused merge" };
const SLOT_ITEMS = 3; // a slot wait names this many busy items, then `+N`
const GAP_MIN_MS = 5 * 60_000; // a gap no wait explains shows from this length

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// A run's title in words. `reason` is the reason of the newest rework entry before the run (what a `rework` fix run fixes).
const FIX_CAUSE: Record<string, string> = { "review-fix": "the review findings", "verify-fix": "the verify fail" };
// What a run says by its role and status; `who` is the role's name. A pair with no entry falls back to the role and the status.
const STATUS_TITLE: Record<string, (e: RunEntry, who: string) => string> = {
  "planner:planned": (_e, who) => `${who} planned the work`,
  "implementer:awaiting-approval": (e, who) => (e.pr ? `${who} opened PR ${e.pr}` : `${who} handed over`),
  "implementer:design-review": (_e, who) => `${who} opened a design draft`,
  "implementer:split": (_e, who) => `${who} split the issue`,
  "reviewer:reviewed": (e, who) => (e.findings ? `${who}: ${plural(e.findings, "finding")}` : `${who}: no findings`),
  "verifier:pass": (e, who) => `${who} passed ${e.pr ? `PR ${e.pr}` : "the PR"}`,
  "verifier:fail": (e, who) => `${who} failed ${e.pr ? `PR ${e.pr}` : "the PR"}`,
};
const ANY_STATUS_TITLE: Record<string, string> = { "needs-user": "asks you", failed: "failed" };

// A failed or asking run says so before it says what it fixes. A fix run with no status that has not ended is still fixing.
function briefTitle(e: RunEntry, reason: string | null): string {
  const who = isAgentRole(e.role) ? ROLE_LABEL[e.role as AgentRole] : capital(e.role);
  if (e.status && ANY_STATUS_TITLE[e.status]) return `${who} ${ANY_STATUS_TITLE[e.status]}`;
  if (e.cause) {
    const target = e.cause === "rework" ? (reason && FIX_REASON[reason]) || "the merge problem" : FIX_CAUSE[e.cause];
    return `${who} ${e.status || e.ended ? "fixed" : "is fixing"} ${target}`;
  }
  const named = STATUS_TITLE[`${e.role}:${e.status}`];
  if (named) return named(e, who);
  if (e.status) return `${who} ${e.status}`;
  return e.ended ? `${who} ended` : `${who} is working`;
}

// A run's detail line: its provider and model, the PR and the head it worked on (an older head says so), the note.
const runDetail = (e: RunEntry) =>
  [[e.provider, e.model].filter(Boolean).join(" · "), e.pr ? `PR ${e.pr}` : "", e.stale ? `Older head${e.head ? ` ${shortSha(e.head)}` : ""}` : shortSha(e.head), e.note ?? ""].filter(Boolean).join(" · ") || null;

// The line of a slot wait: how long, for which role, and the items that held the slots (the first few, then `+N`).
function slotWaitText(e: RunEntry, full: boolean): string {
  const { ms, busy } = e.slotWait!;
  const shown = full ? busy : busy.slice(0, SLOT_ITEMS);
  const items = shown.map((n) => `#${n}`).join(", ") + (busy.length > shown.length ? ` +${busy.length - shown.length}` : "");
  const slot = isAgentRole(e.role) ? `${/^[aeiou]/.test(e.role) ? "an" : "a"} ${e.role} slot` : "a slot";
  return `Waited ${span(ms)} for ${slot}${busy.length ? `: ${items}` : ""}`;
}

// Who answered, in the maintainer's words: the maintainer reads `you`.
const whoText = (by: string | null, me: string | null) => (by === "maintainer" || (by && by === me) ? "you" : by);
const ANSWER_VERB: Record<string, string> = { once: "allowed once", always: "always allowed", deny: "denied" };
const permissionText = (w: RunEntry["permissionWaits"][number], me: string | null): string => {
  const who = whoText(w.by, me);
  const verb = w.answer ? ANSWER_VERB[w.answer] ?? w.answer : null;
  return ["Permission", w.waitMs != null ? span(w.waitMs) : "now", who && verb ? `${who} ${verb}` : null].filter(Boolean).join(" · ");
};

// The segment before a run: its slot wait, else a gap of at least 5 min that no maintainer wait explains.
function runGap(e: RunEntry, explained: boolean, prevEnd: number | null): BriefRow | null {
  if (e.slotWait) return { kind: "gap", text: slotWaitText(e, false), label: slotWaitText(e, true) };
  const ms = prevEnd === null ? 0 : Date.parse(e.at) - prevEnd;
  return !explained && ms >= GAP_MIN_MS ? { kind: "gap", text: `Waited ${span(ms)}` } : null;
}

const quotaWait = (w: RunEntry["quotaWaits"][number]): BriefWait => {
  const text = `Quota${w.ms != null ? ` · ${span(w.ms)}` : " · now"}${w.pool ? ` · ${w.pool}` : ""}`;
  return { kind: "quota", text, label: text };
};

function runNode(e: RunEntry, i: number, c: { now: number; me: string | null; selected: string | null; reason: string | null }): BriefRow {
  const waits: BriefWait[] = [
    ...e.quotaWaits.map(quotaWait),
    ...e.permissionWaits.map((w): BriefWait => ({ kind: "permission", text: permissionText(w, c.me), label: `${permissionText(w, c.me)}${w.subject ? `: ${w.subject}` : ""}` })),
  ];
  const title = briefTitle(e, c.reason);
  const time = clock(e.at, c.now);
  return {
    kind: "node", key: `${i}:${e.run}`, at: e.at, time, badge: badgeOf(e.role, e.provider), avatar: null, title, detail: runDetail(e),
    label: [time, title, e.stale ? `read an older head${e.head ? ` ${shortSha(e.head)}` : ""}` : null, ...waits.map((w) => w.label)].filter(Boolean).join(", "),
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
function approvalWords(e: Exclude<Entry, RunEntry>, me: string | null): { title: string; avatar: string | null } {
  const verb = e.outcome === "rejected" ? "rejected" : "approved";
  const pr = e.pr ? `PR ${e.pr}` : "the PR";
  if (e.role === "supervisor") return { title: `Supervisor ${verb} ${pr}`, avatar: null };
  const who = whoText(e.by ?? null, me);
  if (!who) return { title: `Someone ${verb} ${pr}`, avatar: null };
  // A login keeps its own case.
  return who === "you" ? { title: `You ${verb} ${pr}`, avatar: null } : { title: `${who} ${verb} ${pr}`, avatar: who };
}

// An item event: the engine's steps wear the engine badge (a merged PR the merge purple), the rest their kind's badge.
function eventNode(e: Exclude<Entry, RunEntry>, i: number, now: number, me: string | null): BriefRow {
  const time = clock(e.at, now);
  const words = e.kind === "approval" ? approvalWords(e, me) : null;
  const title = words?.title ?? capital(e.text);
  return { kind: "node", key: `${i}:${e.kind}`, at: e.at, time, badge: eventBadge(e), avatar: words?.avatar ?? null, title, detail: null, label: `${time}, ${title}`, fail: e.kind === "fail", run: null, selected: false, waits: [] };
}

// The maintainer waits that ended at or before `at` and are not drawn yet: one gap row each (marked done).
function closedWaits(spans: { why: string; to: string | null; ms: number | null; done: boolean }[], at: string): BriefRow[] {
  const rows: BriefRow[] = [];
  for (const s of spans) {
    if (s.done || s.to === null || Date.parse(s.to) > Date.parse(at)) continue;
    s.done = true;
    rows.push({ kind: "gap", text: `${s.why === "pass" ? "Waited for your approval" : "Waited for your answer"}${s.ms != null ? ` · ${span(s.ms)}` : ""}` });
  }
  return rows;
}

// `me`: the maintainer's login, so an answer by them reads `you`.
export function briefView(brief: LineBrief, pressed: string | null, now: number, me: string | null = null): { rows: BriefRow[]; selected: string | null } {
  const selected = selectedRun(brief, pressed);
  const rows: BriefRow[] = [];
  // A maintainer wait ends when the next entry starts: its gap sits before the first entry at or after its end.
  const spans = brief.durations.maintainerWait.spans.map((s) => ({ ...s, done: false }));
  let round: number | null = null;
  let prevEnd: number | null = null;
  let reason: string | null = null; // the reason of the newest rework entry so far
  for (const [i, e] of brief.entries.entries()) {
    const waited = closedWaits(spans, e.at);
    rows.push(...waited);
    const explained = waited.length > 0;
    if (round !== null && e.round !== round) rows.push({ kind: "round", round: e.round });
    round = e.round;
    if (isRun(e)) {
      const wait = runGap(e, explained, prevEnd);
      if (wait) rows.push(wait);
      rows.push(runNode(e, i, { now, me, selected, reason }));
      prevEnd = Math.max(prevEnd ?? -Infinity, Date.parse(e.ended ?? e.reported ?? e.at));
    } else {
      rows.push(eventNode(e, i, now, me));
      if (e.kind === "rework" && e.reason) reason = e.reason;
      prevEnd = Math.max(prevEnd ?? -Infinity, Date.parse(e.at));
    }
  }
  for (const s of spans) if (!s.done && s.to === null) rows.push({ kind: "gap", text: `Waiting for you · since ${clock(s.from, now)}` });
  return { rows, selected };
}

// Which actions show: only the selected run's, only while its state allows them. `row` is the selected run's row from the
// runs feed (never another run of the timeline); `selected` is the run the brief selects, and a row of another run gets nothing.
export type BriefActions = { retry: boolean; handOff: boolean; cancel: boolean; open: boolean };
export function briefActions(row: RunRow | null, selected: string | null): BriefActions {
  if (!row || row.run !== selected) return { retry: false, handOff: false, cancel: false, open: false };
  return { retry: canRetry(row), handOff: canHandOff(row), cancel: canCancel(row), open: !!row.agentId };
}

// The brief's headline in two lines: who and when first, then the run's meta (provider, model, attempt, run id).
export function headlineText(r: RunRow, startedBy: string, age: string): { who: string; meta: string } {
  return {
    who: age === "never" ? `Started by ${startedBy}` : `Started by ${startedBy} · ${age} ago`,
    meta: [`run ${r.run}`, [r.provider, r.model].filter(Boolean).join(" · "), `attempt ${r.attempt}`].filter(Boolean).join(" · "),
  };
}

// The Hand off line: the pool, and the reset time when there is one.
export const handOffText = (pool: string, resets: string | null): string => `Waiting for ${pool} quota${resets ? ` · resets ${resets}` : ""}`;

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
