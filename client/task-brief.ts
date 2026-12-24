// The task brief's view model (docs/design.md 10.11): one item's timeline from `apm.line.brief` as rows the component
// draws, with the pressed run selected. Pure, so a test reads it without a screen.
import { AGENT_COLORS, isAgentRole, providerOf, ROLE_ICON, type AgentRole, type CardAgent } from "../shared/agents.ts";
import type { LineBrief, ShipItem } from "../shared/agents-line.ts";
import { canCancel, canHandOff, canRetry, clock, type RunRow } from "../shared/panel.ts";
import { shortSha } from "../shared/helpers.mjs";

type Entry = LineBrief["entries"][number];

// The role's badge: the provider's shade for the role, and the role's icon. An unknown role or provider is neutral.
export type Badge = { color: string; icon: string | null; role: string };
export function badgeOf(role: string, provider: string | null): Badge {
  const known = isAgentRole(role);
  return { color: AGENT_COLORS[providerOf(provider)][known ? (role as AgentRole) : "implementer"], icon: known ? ROLE_ICON[role as AgentRole] : null, role };
}

// A wait inside a node: quota or permission, drawn as a dashed segment with its length.
export type BriefWait = { kind: "quota" | "permission"; text: string };

export type BriefRow =
  | { kind: "round"; round: number }
  | { kind: "gap"; text: string }
  | {
    kind: "node"; key: string; at: string; time: string; since: string | null; badge: Badge | null; title: string; detail: string | null;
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

// A run's detail line: its provider and model, the PR and the head it worked on.
const runDetail = (e: Extract<Entry, { kind: "run" }>) =>
  [[e.provider, e.model].filter(Boolean).join(" · "), e.pr ? `PR ${e.pr}` : "", shortSha(e.head), e.note ?? ""].filter(Boolean).join(" · ") || null;

export function briefView(brief: LineBrief, pressed: string | null, now: number): { rows: BriefRow[]; selected: string | null } {
  const selected = selectedRun(brief, pressed);
  const rows: BriefRow[] = [];
  // A maintainer wait ends when the next entry starts: its gap sits before the first entry at or after its end.
  const spans = brief.durations.maintainerWait.spans.map((s) => ({ ...s, done: false }));
  let round: number | null = null;
  let prev: string | null = null;
  for (const [i, e] of brief.entries.entries()) {
    for (const s of spans) {
      if (!s.done && s.to !== null && Date.parse(s.to) <= Date.parse(e.at)) {
        s.done = true;
        rows.push({ kind: "gap", text: `${s.why === "pass" ? "Waited for your approval" : "Waited for your answer"}${s.ms != null ? ` · ${span(s.ms)}` : ""}` });
      }
    }
    if (round !== null && e.round !== round) rows.push({ kind: "round", round: e.round });
    round = e.round;
    const run = isRun(e);
    const fail = run ? e.status === "fail" || (e.role === "reviewer" && (e.findings ?? 0) > 0) : e.kind === "fail";
    const waits: BriefWait[] = run
      ? [
        ...e.quotaWaits.map((w): BriefWait => ({ kind: "quota", text: `Quota wait${w.pool ? ` ${w.pool}` : ""}${w.ms != null ? ` · ${span(w.ms)}` : " · now"}` })),
        ...e.permissionWaits.map((w): BriefWait => ({ kind: "permission", text: `Permission wait${w.subject ? ` ${w.subject}` : ""}${w.waitMs != null ? ` · ${span(w.waitMs)}` : " · now"}` })),
      ]
      : [];
    const findings = run && e.findings ? ` · ${e.findings} finding${e.findings === 1 ? "" : "s"}` : "";
    rows.push({
      kind: "node", key: `${i}:${run ? e.run : e.kind}`, at: e.at, time: clock(e.at, now), since: e.sinceMs != null && prev ? span(e.sinceMs) : null,
      badge: run ? badgeOf(e.role, e.provider) : e.role ? badgeOf(e.role, null) : null,
      title: run ? `${e.role} ${e.status ?? (e.ended ? "ended" : "running")}${findings}` : e.text, detail: run ? runDetail(e) : null, fail, run: run ? e.run : null,
      selected: run && e.run === selected, waits,
    });
    prev = e.at;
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
