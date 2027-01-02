// Agent statistics in the board (docs/design.md section 8): the RPC contract and the pure step that turns the output of
// `apm-flow stats --json` into the rows the Stats view and the PR summary show. No Node imports: the client loads it.
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { group, type StatsRow, type StatsRun } from "./stats-view.mjs";

export type { StatsRow, StatsRun };
// `24h` is no longer offered but stays valid, so an old `apm.stats` input and a kept entry still parse. `yesterday` is the
// previous full calendar day of the report time zone.
export const STATS_WINDOWS = ["24h", "yesterday", "7d", "30d", "all"] as const;
export type StatsWindow = (typeof STATS_WINDOWS)[number];
export const DEFAULT_WINDOW: StatsWindow = "7d";
// The By issue list shows this many rows first, and Show more adds STATS_PAGE more each time (8.2 item 4).
export const STATS_FIRST = 5;
export const STATS_PAGE = 25;

const tokens = z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number(), cacheWrite1h: z.number() });
export const statsRowSchema = z.object({
  key: z.string(), runs: z.number(), activeMs: z.number(), messages: z.number(), tokens, costUsd: z.number(), unpriced: z.boolean(),
});
// issue null: runs that name no issue (the command's "-" key), shown as "No issue". title null: not read (yet).
export const issueRowSchema = statsRowSchema.extend({ issue: z.number().nullable(), title: z.string().nullable() });
export type IssueRow = z.infer<typeof issueRowSchema>;

// The manual review figures of `apm-flow stats --json` (permissionStats in workflow/lib/stats.mjs). Rates are null
// when nothing was asked.
const permissionRate = z.object({
  requests: z.number(), rule: z.number(), denied: z.number(), pending: z.number(), unattended: z.number(), manual: z.number(),
  manualRate: z.number().nullable(), runs: z.number(), manualRuns: z.number(), runRate: z.number().nullable(),
});
// Where each request ended (docs/design.md 8.3): whitelist + blacklist + escalated = requests, and the escalated figures
// (autopilot, human, later, unrecorded) add up to escalated. Absent from an older CLI.
export const permissionFlowSchema = z.object({
  requests: z.number(), whitelist: z.number(), blacklist: z.number(), escalated: z.number(), autopilot: z.number(),
  human: z.object({ once: z.number(), always: z.number(), denied: z.number(), answered: z.number(), advance: z.number() }),
  later: z.object({ allowed: z.number(), denied: z.number() }),
  unrecorded: z.object({ closed: z.number(), open: z.number() }),
});
export type PermissionFlow = z.infer<typeof permissionFlowSchema>;
export const permissionStatsSchema = z.object({
  from: z.string().nullable(),
  total: permissionRate,
  flow: permissionFlowSchema.nullable().optional(),
  byDay: z.array(permissionRate.extend({ day: z.string() })),
  byRole: z.array(permissionRate.extend({ role: z.string() })),
  top: z.array(z.object({ command: z.string(), count: z.number(), example: z.string() })),
});
export type PermissionStats = z.infer<typeof permissionStatsSchema>;
export type PermissionRate = z.infer<typeof permissionRate>;

// The delivery figures of `apm-flow stats --json` (deliveryStats in workflow/lib/delivery-stats.mjs). Medians, rates and
// changes are null when there is nothing to take them from.
const deliveryFigures = z.object({
  merged: z.number(), cycleMedianMs: z.number().nullable(), cycleN: z.number(), firstPassRate: z.number().nullable(), findingsPerPr: z.number().nullable(),
});
const deliveryDay = z.object({ day: z.string(), merged: z.number(), cycleMedianMs: z.number().nullable(), firstPassRate: z.number().nullable(), findingsPerPr: z.number().nullable() });
const deliveryWindow = z.object({ since: z.string(), until: z.string() });
const countedRate = z.object({ rate: z.number().nullable(), n: z.number() });
const roleModelRow = z.object({
  role: z.enum(["planner", "implementer", "reviewer", "verifier", "unknown"]), provider: z.string(), model: z.string(),
  runs: z.number(), costUsd: z.number().nullable(), unpriced: z.boolean(),
  plans: z.number().optional(), costPerPlan: z.number().nullable().optional(),
  prs: z.number().optional(), merged: z.number().optional(), sharedPrs: z.number().optional(), reviseRounds: z.number().optional(), costPerMerged: z.number().nullable().optional(),
  firstPass: countedRate.optional(), rework: countedRate.optional(),
  reviews: z.number().optional(), findings: z.number().optional(), findingsPerReview: countedRate.optional(), costPerFinding: z.number().nullable().optional(),
  verifications: z.number().optional(), blocking: z.number().optional(), blockingN: z.number().optional(), firstVerdictFail: countedRate.optional(), costPerBlocking: z.number().nullable().optional(),
});
export const deliveryStatsSchema =z.object({
  window: deliveryWindow,
  previous: deliveryWindow.extend(deliveryFigures.shape),
  ...deliveryFigures.shape,
  change: z.object({ merged: z.number().nullable(), cycleMedianMs: z.number().nullable(), firstPassRate: z.number().nullable(), findingsPerPr: z.number().nullable() }),
  series: z.array(deliveryDay),
  // One row per calendar day of `timeZone` (report.timeZone), from the day that holds the window start. Replaces `series`
  // (UTC days), which stays for an older board. Absent from an older CLI.
  days: z.object({ timeZone: z.string(), rows: z.array(deliveryDay) }).optional(),
  // costUsd, tokens (all five kinds) and unpriced are null for an agent with no transcript run, and absent from an older CLI.
  byAgent: z.array(z.object({
    agent: z.string(), prs: z.number(), merged: z.number(), reviseRounds: z.number(), medianMs: z.number().nullable(),
    costUsd: z.number().nullable().optional(), tokens: z.number().nullable().optional(), unpriced: z.boolean().nullable().optional(),
  })),
  // One row per role, provider and model (workflow/spec/report.md, "Delivery metrics"). Absent from an older CLI.
  // Only the role-specific fields that a role has are set.
  byRoleModel: z.array(roleModelRow).optional(),
});
export type DeliveryStats = z.infer<typeof deliveryStatsSchema>;

// Explicit bounds of one read (ISO instants): [since, until) is the window, [previousSince, since) the comparison window.
// The host checks them against the window and the report zone (server/stats.ts) and runs the CLI with them.
export const statsBoundsSchema = z.object({ timeZone: z.string(), previousSince: z.string(), since: z.string(), until: z.string() });
export type StatsBounds = z.infer<typeof statsBoundsSchema>;

export const agentStatsOk = z.object({
  status: z.literal("ok"),
  checkout: z.string(),
  computedAt: z.string(),
  since: z.string().nullable(),
  totals: statsRowSchema,
  byRole: z.array(statsRowSchema),
  // rows: the numbered issues asked for, by cost, then "No issue" last when it has runs; total: every numbered issue.
  byIssue: z.object({ rows: z.array(issueRowSchema), total: z.number() }),
  unpriced: z.boolean(),
  // null: the CLI printed none (an older one), and always for a PR's view.
  permissions: permissionStatsSchema.nullable(),
  // null: the CLI printed none (an older one, or --since all), and always for a PR's view.
  delivery: deliveryStatsSchema.nullable(),
  // true: the last saved read, shown while a fresh one is read (the board server has just started). computedAt is the saved read's time.
  stale: z.boolean().optional(),
  // The bounds of the request, echoed.
  bounds: statsBoundsSchema.optional(),
});
export type AgentStats = z.infer<typeof agentStatsOk>;

// With pr, the result covers that PR's runs and those of the issues it closes, over all time; byIssue is empty.
export const agentStats = defineRpc({
  name: "apm.stats",
  input: z.object({
    repo: z.string(),
    window: z.enum(STATS_WINDOWS),
    pr: z.number().int().positive().optional(),
    issues: z.object({ offset: z.number().int().min(0), limit: z.number().int().min(0).max(10_000) }).optional(),
    refresh: z.boolean().optional(),
    // Only with window yesterday, 7d or 30d; any other use is an error result.
    bounds: statsBoundsSchema.optional(),
  }),
  output: z.discriminatedUnion("status", [
    agentStatsOk,
    z.object({ status: z.literal("no-checkout") }),
    z.object({ status: z.literal("error"), message: z.string() }),
  ]),
});

// The Eva count datasets of `apm-flow eva --json` (workflow/lib/eva-public.mjs; docs/design.md 13.4). Each schema names every
// field that may pass, and zod drops the rest, so a field that the CLI adds later does not reach the board. Every figure is
// a count, a rate, a median or an ID from a fixed list. The result renames four datasets: reviewOutcomes is `reviews`,
// ciRecovery is `ci`, intervention is `person` and comparison is `change`.
export const EVA_WINDOWS = ["yesterday", "7d", "30d"] as const;
export type EvaWindow = (typeof EVA_WINDOWS)[number];

const figure = z.number().nullable();
const figures = z.record(z.string(), figure);
const evaRate = z.object({ count: figure, denominator: figure, rate: figure });
const evaStat = z.object({ count: figure, median: figure, p90: figure });
const evaTally = z.object({ cohort: figure, outcomes: figures, regressions: figures, rates: figures, denominators: figures });
const evaSide = z.object({ numerator: figure, denominator: figure, value: figure });
const evaRows = z.array(z.object({ measure: z.string(), previous: evaSide, current: evaSide, change: figure }));
const evaPart = z.object({ read: figure, cut: figure });
const evaCoverageSide = z.object({ runs: evaPart, events: evaPart, decisions: evaPart, recordsCut: z.number() }).nullable();

const evaReviews = z.object({
  runs: figure, samples: figure, excluded: figure, unclassifiable: figure, noRevision: figure, duplicates: figure, outsideWindow: figure, byClass: figures,
});
const evaCi = z.object({
  affectedIssues: figure, affectedPrs: figure, chains: figure, repairs: figure, repeatedChains: figure,
  outcomes: figures, events: figures, attempts: figures, elapsedMs: evaStat, ambiguous: figure,
});
const evaPerson = z.object({
  admittedIssues: figure,
  personRequired: figures,
  // The count buckets by outcome (person, automatic, dismissed, open). Absent until the CLI prints them.
  decisionCards: figures.optional(),
  permissionAsks: figures.optional(),
  recovery: z.object({
    failures: figure, mature: figure, immature: figure, unknown: figure, closedWithoutRecovery: figure,
    attempts: evaRate, manualAttempts: evaRate, recovered: evaRate, unrecovered: evaRate, durationMs: evaStat,
    repeatedFailures: evaRate.extend({ immature: figure }),
  }),
});
const evaFailures = z.object({
  affectedIssues: figure,
  candidates: z.array(z.object({
    class: z.string(), tier: z.string(), cause: z.string(), affected: figure, exposed: figure, rate: evaRate, recurring: z.boolean(), issues: z.array(z.number().int().positive()),
  })),
});
const evaQuality = evaTally.extend({ groups: z.record(z.string(), z.record(z.string(), evaTally)), omittedGroups: z.number() });
const evaChange = z.object({
  quality: z.object({ rows: evaRows, groups: z.record(z.string(), z.record(z.string(), evaRows)) }),
  intervention: evaRows, ciRecovery: evaRows, failures: evaRows,
});
const evaWindowPair = z.object({ since: z.string().nullable(), until: z.string().nullable() });

// The JSON of `apm-flow eva --json` as far as the board reads it. The datasets are absent when `complete` is false.
export const evaDocSchema = z.object({
  v: z.literal(1),
  kind: z.literal("eva.counts"),
  complete: z.boolean(),
  reason: z.string().optional(),
  windows: z.object({ current: evaWindowPair, previous: evaWindowPair }),
  coverage: z.object({ current: evaCoverageSide, previous: evaCoverageSide }),
  reviewOutcomes: evaReviews.optional(),
  ciRecovery: evaCi.optional(),
  quality: evaQuality.optional(),
  intervention: evaPerson.optional(),
  failures: evaFailures.optional(),
  comparison: evaChange.optional(),
});

// complete false: `reason` names the limit that stopped the read, and the datasets are null. `titles` maps the issue numbers of
// the Failure ranking to their titles (the server adds it); an issue with no title is absent. stale: the last saved complete
// read, shown while a fresh one is read.
export const evaStatsOk = z.object({
  status: z.literal("ok"),
  computedAt: z.string(),
  bounds: statsBoundsSchema,
  complete: z.boolean(),
  reason: z.string().optional(),
  coverage: z.object({ current: evaCoverageSide, previous: evaCoverageSide }),
  quality: evaQuality.nullable(),
  reviews: evaReviews.nullable(),
  ci: evaCi.nullable(),
  person: evaPerson.nullable(),
  failures: evaFailures.nullable(),
  change: evaChange.nullable(),
  titles: z.record(z.string(), z.string()),
  stale: z.boolean().optional(),
});
export type EvaStats = z.infer<typeof evaStatsOk>;

// Eva figures of one repository for the window and bounds of `apm.stats`. `unavailable`: no checkout on this host (`checkout`),
// or an apm-flow with no `eva` command (`cli`). Every error message is fixed text: no exception, command output or path.
export const agentEva = defineRpc({
  name: "apm.eva",
  input: z.object({ repo: z.string(), window: z.enum(EVA_WINDOWS), bounds: statsBoundsSchema, refresh: z.boolean().optional() }),
  output: z.discriminatedUnion("status", [
    evaStatsOk,
    z.object({ status: z.literal("error"), message: z.string() }),
    z.object({ status: z.literal("unavailable"), reason: z.enum(["checkout", "cli"]) }),
  ]),
});

// The kept answer of `apm.stats` (client/kept-read.ts): one window per repository, stored with its figures. An entry whose
// window is not one of STATS_WINDOWS is a miss.
export const keptStatsSchema = z.object({ window: z.enum(STATS_WINDOWS), data: agentStatsOk });

// The supervisor's day (`apm-flow supervisor summary --json`, supervisorDay in workflow/lib/stats.mjs): counts of the supervisor's
// swaps and its permission and code decisions, and the process-defect issues it filed, each once.
export const supervisorDaySchema = z.object({
  since: z.string().nullable(),
  swaps: z.number(),
  permissions: z.object({ approved: z.number(), escalated: z.number() }),
  code: z.object({ approved: z.number(), escalated: z.number() }),
  defects: z.array(z.object({ issue: z.number().int(), title: z.string(), at: z.union([z.string(), z.number()]).nullable().optional() })),
});
export type SupervisorDay = z.infer<typeof supervisorDaySchema>;

// The summary of the report day for one repository, from the repository's checkout on this host. The day is the calendar day of the
// effective report time zone (the host zone by default); `day.since` is its first instant, the same one the rich sidebar counts from.
export const supervisorSummary = defineRpc({
  name: "apm.supervisor.summary",
  input: z.object({ repo: z.string(), refresh: z.boolean().optional() }),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("ok"), computedAt: z.string(), day: supervisorDaySchema }),
    z.object({ status: z.literal("no-checkout") }),
    z.object({ status: z.literal("error"), message: z.string() }),
  ]),
});

// Where each board repository's statistics come from on this host: a path set in Settings, the machine's repository
// registry, a Paseo workspace, or none.
export const checkoutSchema = z.object({ repo: z.string(), path: z.string().nullable(), source: z.enum(["settings", "registry", "workspace"]).nullable() });
export const statsCheckouts = defineRpc({ name: "apm.stats.checkouts", input: z.object({}), output: z.object({ checkouts: z.array(checkoutSchema) }) });
// Checked on Save, like checkRepos: each path must be a git checkout whose origin is that repository.
export const checkCheckouts = defineRpc({
  name: "apm.stats.check",
  input: z.object({ checkouts: z.record(z.string(), z.string()) }),
  output: z.object({ errors: z.record(z.string(), z.string()) }),
});

const sum = (key: string, rows: StatsRow[]): StatsRow => {
  const t = { key, runs: 0, activeMs: 0, messages: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 }, costUsd: 0, unpriced: false };
  for (const r of rows) {
    t.runs += r.runs;
    t.activeMs += r.activeMs;
    t.messages += r.messages;
    for (const k of Object.keys(t.tokens) as (keyof StatsRow["tokens"])[]) t.tokens[k] += r.tokens[k];
    t.costUsd += r.costUsd;
    t.unpriced ||= r.unpriced;
  }
  return t;
};
// All five token kinds, the Tokens total.
export const tokenTotal = (r: Pick<StatsRow, "tokens">) => r.tokens.input + r.tokens.output + r.tokens.cacheRead + r.tokens.cacheWrite + r.tokens.cacheWrite1h;

// The runs of one PR: those that name it, and those of the issues it closes.
export const prRuns = (runs: StatsRun[], pr: number, issues: number[]) => runs.filter((r) => r.pr === pr || (r.issue !== null && issues.includes(r.issue)));

// The view of a set of runs: totals, the role rows in the kit's order, and the issue rows by cost with the
// numbered issues in [offset, offset + limit) and "No issue" last. Titles are filled in by the server.
export function statsView(runs: StatsRun[], page: { offset: number; limit: number } = { offset: 0, limit: STATS_FIRST }) {
  const byRole = group(runs, "role");
  const issues = group(runs, "issue");
  const numbered = issues.filter((r) => r.key !== "-");
  const none = issues.find((r) => r.key === "-");
  const rows: IssueRow[] = [
    ...numbered.slice(page.offset, page.offset + page.limit).map((r) => ({ ...r, issue: Number(r.key.slice(1)), title: null })),
    ...(none ? [{ ...none, issue: null, title: null }] : []),
  ];
  return { totals: sum("total", byRole), byRole, byIssue: { rows, total: numbered.length }, unpriced: byRole.some((r) => r.unpriced) };
}

// The next longer window, for the "no runs" state's button; null after 30 days (the view offers no All time). It follows the offered order, so the hidden 24h
// leads to 7 days, not to Last day.
const LONGER: Record<StatsWindow, StatsWindow | null> = { yesterday: "7d", "24h": "7d", "7d": "30d", "30d": null, all: null };
export const longerWindow = (w: StatsWindow): StatsWindow | null => LONGER[w];
